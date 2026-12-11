import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile, lstat, rename, rm, copyFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { makePrivate, version } from "./config.ts";

const databases = ["hub.db", "router-memory/router-memory.sqlite", "watchdog/incidents.sqlite", "feishu-chat.sqlite"];
const configuration = ["config.json","master.key","secrets.env","rules.json","rules.json.router-projects.json","rules.json.router-plans.json","feishu-chat.json","watchdog/token","service-manager/settings.json","service-manager/token","service-manager/recovery.json"];
const privateFolders = ["router-requests", "router-providers", "dsh-routes", "worker"];
const immutableTree = (name: string) => configuration.includes(name) || databases.includes(name) ||
  privateFolders.some((folder) => name.startsWith(folder + "/")) || name === "console.env.local";
const safeName = (name: string) => immutableTree(name) && !isAbsolute(name) && !name.includes("\\") &&
  name.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes(":"));
type Entry = { name: string; sha256: string; schema?: number; envelope?: { iv: string; tag: string } };
export type Manifest = { format: 1; at: string; revision: string; includesData: boolean; salt: string | null; hubIdentity: string | null; files: Entry[]; mac?: string };

async function inspect(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("数据库未通过完整性检查。");
    return Number(db.prepare("PRAGMA user_version").get()?.user_version);
  } finally { db.close(); }
}
async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}
async function regular(path: string) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry && !entry.isFile()) throw Error("备份文件必须是普通文件。");
  return entry !== null;
}
async function discover(path: string, prefix: string, depth = 0): Promise<string[]> {
  if (depth > 8) throw Error("备份子目录层级过深。");
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!found) return [];
  if (!found.isDirectory()) throw Error("备份数据目录无效。");
  const results: string[] = [];
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw Error("备份目录内含符号链接。");
    const name = prefix + "/" + item.name;
    if (item.isDirectory()) results.push(...await discover(join(path, item.name), name, depth + 1));
    else if (item.isFile()) results.push(name);
  }
  return results.filter(safeName);
}
async function identity(home: string) {
  const path = join(home, "master.key");
  return await regular(path) ? createHash("sha256").update(await readFile(path)).digest("hex") : null;
}
export const backupKey = (passphrase: string, salt: Buffer) => {
  if (passphrase.length < 12) throw Error("请提供至少 12 个字符的本机备份口令。");
  return scryptSync(passphrase, salt, 32);
};
export async function createBackup(home: string, target: string, passphrase?: string, checkout?: string) {
  const output = resolve(target);
  if (!relative(resolve(home), output).startsWith("..")) throw Error("备份应写入数据目录以外的新目录。");
  const salt = passphrase === undefined ? null : randomBytes(16);
  const key = salt && backupKey(passphrase!, salt);
  await mkdir(output, { mode: 0o700 });
  makePrivate(output);
  const temporary = join(output, ".staging");
  try {
    const manifest: Manifest = { format: 1, at: new Date().toISOString(), revision: version(), includesData: !!key,
      salt: salt?.toString("hex") ?? null, hubIdentity: await identity(home), files: [] };
    if (key) {
      await mkdir(temporary, { mode: 0o700 });
      const additional = (await Promise.all(privateFolders.map((folder) => discover(join(home, folder), folder)))).flat();
      const names = [...configuration, ...databases, ...additional, ...(checkout ? ["console.env.local"] : [])];
      if (names.length > 20000) throw Error("数据文件数超出备份限制。");
      for (const name of names) {
        const source = name === "console.env.local" ? join(checkout!, ".env.local") : join(home, name);
        if (!await regular(source)) continue;
        const database = databases.includes(name);
        const staging = join(temporary, "snapshot");
        if (database) {
          const db = new DatabaseSync(source, { readOnly: true });
          try { await backup(db, staging); } finally { db.close(); }
        }
        const schema = database ? await inspect(staging) : undefined;
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(name));
        const encrypted = join(output, String(manifest.files.length) + ".bin");
        await pipeline(createReadStream(database ? staging : source), cipher, createWriteStream(encrypted, { mode: 0o600, flags: "wx" }));
        manifest.files.push({ name, schema, sha256: await digest(encrypted), envelope: { iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex") } });
        if (database) await rm(staging);
      }
      await rm(temporary, { recursive: true });
    } else {
      for (const name of databases) if (await regular(join(home, name))) {
        const db = new DatabaseSync(join(home, name), { readOnly: true });
        try { manifest.files.push({ name, sha256: "", schema: Number(db.prepare("PRAGMA user_version").get()?.user_version) }); }
        finally { db.close(); }
      }
    }
    if (key) manifest.mac = manifestMac(key, manifest).toString("hex");
    await writeFile(join(output, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: "wx" });
    return manifest;
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
}

function manifestMac(key: Buffer, manifest: Manifest) {
  const { mac: _mac, ...contents } = manifest;
  return createHmac("sha256", key).update("Agent-Ailoop backup manifest\0").update(JSON.stringify(contents)).digest();
}

export async function restoreBackup(source: string, target: string, passphrase: string) {
  const output = resolve(target);
  const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8")) as Manifest;
  if (manifest.format !== 1 || !manifest.includesData || !/^[a-f0-9]{32}$/.test(manifest.salt ?? "") ||
      !Array.isArray(manifest.files) || manifest.files.length > 20000 ||
      new Set(manifest.files.map(({ name }) => name)).size !== manifest.files.length) throw Error("完整备份清单无效。");
  if (await lstat(output).catch(() => null)) throw Error("恢复目标必须是不存在的独立数据目录。");
  const key = backupKey(passphrase, Buffer.from(manifest.salt!, "hex"));
  if (!/^[a-f0-9]{64}$/.test(manifest.mac ?? "") ||
      !timingSafeEqual(Buffer.from(manifest.mac!, "hex"), manifestMac(key, manifest))) {
    throw Error("备份清单认证失败。");
  }
  const staging = join(dirname(output), ".ailoop-restore-" + randomBytes(10).toString("hex"));
  await mkdir(staging, { mode: 0o700 });
  makePrivate(staging);
  try {
    for (const [index, entry] of manifest.files.entries()) {
      if (!safeName(entry.name) || !entry.envelope || !/^[a-f0-9]{24}$/.test(entry.envelope.iv) ||
          !/^[a-f0-9]{32}$/.test(entry.envelope.tag)) throw Error("备份路径或加密信息无效。");
      const original = join(source, index + ".bin");
      if (!await regular(original) || await digest(original) !== entry.sha256) throw Error("备份文件校验失败。");
      const path = join(staging, entry.name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.envelope.iv, "hex"))
        .setAAD(Buffer.from(entry.name)).setAuthTag(Buffer.from(entry.envelope.tag, "hex"));
      await pipeline(createReadStream(original), decipher, createWriteStream(path, { flags: "wx", mode: 0o600 }));
      if (databases.includes(entry.name) && entry.schema !== await inspect(path)) throw Error("恢复数据库版本与清单不一致。");
    }
    if (await identity(staging) !== manifest.hubIdentity) throw Error("Hub 身份校验失败。");
    if (await lstat(output).catch(() => null)) throw Error("恢复目标已存在。");
    await rename(staging, output);
    return manifest;
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
}
