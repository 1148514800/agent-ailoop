import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile, lstat, rm, mkdtemp, realpath, copyFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { privateDirectory } from "../agent-autoloop/host/files.ts";
import { backup, DatabaseSync } from "node:sqlite";
import { makePrivate, version } from "./config.ts";

const databases = ["hub.db", "router-memory/router-memory.sqlite", "watchdog/incidents.sqlite", "feishu-chat.sqlite"];
const configuration = ["config.json","master.key","secrets.env","rules.json","rules.json.router-projects.json","rules.json.router-plans.json","feishu-chat.json","watchdog/token","service-manager/settings.json","service-manager/token","service-manager/recovery.json"];
const customRules = ["custom-rules/rules.json", "custom-rules/rules.json.router-projects.json", "custom-rules/rules.json.router-plans.json"];
const privateFolders = ["router-requests", "router-providers", "dsh-routes", "worker"];
const immutableTree = (name: string) => configuration.includes(name) || databases.includes(name) || customRules.includes(name) ||
  privateFolders.some((folder) => name.startsWith(folder + "/")) || name === "console.env.local";
const safeName = (name: string) => immutableTree(name) && !isAbsolute(name) && !name.includes("\\") &&
  name.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes(":"));
type Entry = { name: string; sha256: string; schema?: number; envelope?: { iv: string; tag: string } };
export type Manifest = { format: 1; at: string; revision: string; includesData: boolean; salt: string | null; hubIdentity: string | null; files: Entry[]; required?: string[]; mac?: string };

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
const snapshotPrefix = "ailoop-private-snapshot-";

export async function cleanBackupSnapshots() {
  const parent = await realpath(tmpdir());
  const removed: string[] = [];
  for (const name of await readdir(parent)) {
    const match = /^ailoop-private-snapshot-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
    if (!match) continue;
    const candidate = join(parent, name);
    try {
      const info = await lstat(candidate);
      if (!info.isDirectory() || process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) continue;
      try { process.kill(Number(match[1]), 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      const entries = await readdir(candidate, { withFileTypes: true });
      if (entries.some((item) => !item.isFile() || !/^snapshot(?:-shm|-wal|-journal)?$/.test(item.name))) continue;
      await rm(candidate, { recursive: true });
      removed.push(name);
    } catch { /* A missing or unverified directory is left alone. */ }
  }
  return removed;
}

export async function createBackup(home: string, target: string, passphrase?: string, checkout?: string) {
  const output = resolve(target);
  const actualHome = await realpath(home);
  const actualOutput = join(await realpath(dirname(output)), relative(dirname(output), output));
  const distance = relative(actualHome, actualOutput);
  if (distance === "" || !isAbsolute(distance) && distance !== ".." && !distance.startsWith("../") && !distance.startsWith("..\\")) {
    throw Error("备份应写入数据目录以外的新目录。");
  }
  const salt = passphrase === undefined ? null : randomBytes(16);
  const key = salt && backupKey(passphrase!, salt);
  await mkdir(output, { mode: 0o700 });
  makePrivate(output);
  let temporary: string | undefined;
  try {
    const manifest: Manifest = { format: 1, at: new Date().toISOString(), revision: version(), includesData: !!key,
      salt: salt?.toString("hex") ?? null, hubIdentity: await identity(home), files: [] };
    if (key) {
      temporary = await mkdtemp(join(await realpath(tmpdir()), snapshotPrefix + process.pid + "-"));
      privateDirectory(temporary);
      const selectedRules = process.env.AGENT_AUTOLOOP_RULES ? resolve(process.env.AGENT_AUTOLOOP_RULES) : null;
      const configFile = join(home, "config.json");
      if (!await regular(configFile)) throw Error("缺少必需的备份文件：config.json");
      const profile = JSON.parse(await readFile(configFile, "utf8")) as { hub?: unknown };
      const required = ["config.json",
        ...(profile.hub ? ["hub.db", "master.key", selectedRules ? customRules[0] : "rules.json"] : []),
        ...(selectedRules ? [customRules[0]] : [])];
      manifest.required = [...new Set(required)];
      const additional = (await Promise.all(privateFolders.map((folder) => discover(join(home, folder), folder)))).flat();
      const names = [...configuration, ...databases, ...additional, ...(selectedRules ? customRules : []), ...(checkout ? ["console.env.local"] : [])];
      if (names.length > 20000) throw Error("数据文件数超出备份限制。");
      for (const name of names) {
        const source = name === "console.env.local" ? join(checkout!, ".env.local") : customRules.includes(name) ?
          selectedRules! + name.slice(customRules[0].length) : join(home, name);
        if (!await regular(source)) {
          if (manifest.required.includes(name)) throw Error("缺少必需的备份文件：" + name);
          continue;
        }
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
  finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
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
  if (manifest.required?.some((name) => !manifest.files.some((entry) => entry.name === name))) throw Error("备份缺少必需文件。");
  const staging = join(dirname(output), ".ailoop-restore-" + randomBytes(10).toString("hex"));
  await mkdir(staging, { mode: 0o700 });
  privateDirectory(staging);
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
    await mkdir(output, { mode: 0o700 });
    privateDirectory(output);
    const published = await lstat(output);
    const realOutput = await realpath(output);
    for (const { name } of manifest.files) {
      const current = await lstat(output);
      if (!current.isDirectory() || current.dev !== published.dev || current.ino !== published.ino) {
        throw Error("恢复目标已变化。已保留可核对的恢复文件。");
      }
      const destination = join(output, name);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      if (await realpath(dirname(destination)) !== join(realOutput, relative(output, dirname(destination)))) {
        throw Error("恢复目标子目录已变化。");
      }
      await copyFile(join(staging, name), destination, constants.COPYFILE_EXCL);
    }
    return manifest;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
