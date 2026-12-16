// The native account must never be exported as an API key, nor silently switch providers.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("DSH native login and API key stay independent through discovery, validation and Worker startup", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "official-dsh-")));
  t.after(() => rm(home, { force: true, recursive: true }));
  process.env.DSH_HOME = home;
  process.env.AGENT_AUTOLOOP_HOME = join(home, "console");
  delete process.env.DEEPSEEK_API_KEY;
  const { dshCatalog, configuredDshRoute } = await import("../server/dsh-catalog.ts");
  const { prepareDshProvider, writeDshProvider, savedProviderId } = await import("../server/dsh-provider.ts");
  const { default: dsh } = await import("../agent-autoloop/plugins/dsh/agent.ts");
  const profile = join(home, "profiles", "headless");
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-headless"] } } }));
  const credentials = join(home, ".credentials.yaml");
  const token = "isolated-account-token";
  await writeFile(credentials, JSON.stringify({ version: 1, records: {
    "deepseek-account-platform/default": { kind: "grant", payload: { version: 1, token, issuer: "https://platform.deepseek.com" } },
  }}), { mode: 0o600 });
  const catalog = await dshCatalog();
  assert.ok(!JSON.stringify(catalog).includes(token));
  const account = catalog.find(x => x.id === "deepseek-account");
  const api = catalog.find(x => x.id === "deepseek-official");
  assert.ok(account && !account.reason);
  assert.ok(api?.reason);
  assert.deepEqual(account.models.map(m => m.id), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.deepEqual(account.models[0].efforts, ["off", "low", "high", "max"]);
  const model = "deepseek-flash", effort = "low";
  await assert.rejects(configuredDshRoute(api, model, effort));
  await assert.rejects(configuredDshRoute(account, model, "medium"));
  await assert.rejects(configuredDshRoute(account, "unknown", effort));
  for (const source of [account, api]) {
    if (source === api) {
      await writeFile(credentials, JSON.stringify({ version: 1, refs: { DEEPSEEK_API_KEY: "isolated-key" } }));
      await assert.rejects(configuredDshRoute(account, model, effort));
    }
    const route = await configuredDshRoute(source, model, effort);
    const prepared = await prepareDshProvider(route.settings, model, effort, undefined, route.imported);
    await writeDshProvider(prepared.provider, prepared.secret, model, effort, prepared.imported);
    const providerRef = prepared.provider.ref;
    const directory = join(process.env.AGENT_AUTOLOOP_HOME, "dsh-routes", providerRef);
    assert.deepEqual(await readdir(directory), ["route.yml"]);
    const raw = await readFile(join(directory, "route.yml"), "utf8");
    assert.ok(!raw.includes(token) && !raw.includes("isolated-key") && !raw.includes("llm-pi-ai"));
    assert.ok(raw.includes("https://api.deepseek.com/anthropic"));
    assert.equal(await savedProviderId(providerRef), source.id);
    const turn = { providerRef, model, effort, prompt: "test", resume: null, session: "a", cwd: home, folder: home, contextFile: "", access: "read" as const };
    assert.equal(dsh.environment(turn).DSH_HOME, directory);
    assert.throws(() => dsh.environment({ ...turn, effort: "high" }));
    assert.equal(dsh.read(JSON.stringify({ type: "final", reason: { kind: "completed" }, text: "OK" }), 0, "", providerRef).text, "OK");
    const failure = { type: "final", reason: { kind: "error", error: { message: "ACCOUNT_QUOTA " + token } } };
    const error = dsh.read(JSON.stringify(failure), 1, "", providerRef).error;
    assert.ok(error?.includes("额度不足") && !error.includes(token));
    await writeFile(join(directory, "route.yml"), raw.replace("api.deepseek.com", "example.invalid"));
    assert.throws(() => dsh.environment(turn));
  }
});
