import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

export const AGY_FLAGS = [
  "--print",
  "--output-format",
  "--conversation",
  "--model",
  "--effort",
  "--sandbox",
  "--disable-slash-commands",
];
export const AGY_EFFORT = ["low", "medium", "high", "xhigh", "max"];
export const modelSlug = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const variant = /[-_:](?:low|medium|high|xhigh|max)$/i;
export const fixedEffort = (model: string) => variant.test(model);

export function agyLocations(platform = process.platform, localAppData = process.env.LOCALAPPDATA, home = homedir()) {
  if (platform === "win32")
    return localAppData && win32.isAbsolute(localAppData) ? [win32.join(localAppData, "agy", "bin", "agy.exe")] : [];
  return isAbsolute(home) ? [join(home, ".local", "bin", "agy")] : [];
}

export function agyEnv(env = process.env, probe = false) {
  return Object.fromEntries(
    Object.keys(env)
      .filter((name) => /^AUTOLOOP_ROUTER_/i.test(name) || (probe && /^AGENT_AUTOLOOP_/i.test(name)))
      .map((name) => [name, undefined]),
  );
}

export function parseModels(stdout: string) {
  const ids = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const row = /^\s*([\w][\w.:/-]*)(?:(?:\t[ \t]*|[ \t]{2,})\S.*)?\s*$/.exec(line);
    if (row && modelSlug.test(row[1]) && /[-.:/]/.test(row[1])) ids.add(row[1]);
  }
  return [...ids].slice(0, 150).map((id) => ({ id, fixedEffort: fixedEffort(id) }));
}

export function validateModel(
  models: ReturnType<typeof parseModels>,
  model: string,
  effort: string,
  available: readonly string[] = [],
) {
  if (model && !models.some(({ id }) => id === model)) throw new Error("模型未出现在 agy models 返回的可用列表。");
  if (effort && (fixedEffort(model) || !AGY_EFFORT.includes(effort) || !available.includes(effort))) {
    throw new Error("无法确认此模型支持所选思考强度。若型号已含强度，请留空。");
  }
}

export function parseEfforts(stdout: string) {
  let output: unknown;
  try {
    const envelope = JSON.parse(stdout);
    if (envelope.status === "SUCCESS") output = envelope.response;
  } catch {
    return [];
  }
  if (typeof output !== "string" || /not adjustable|not supported|fixed effort/i.test(output)) return [];
  const list = /^\s*Available(?:\s+effort(?:\s+levels|\s+tiers)?|\s+levels|\s+tiers)?\s*:\s*([a-z, /|]+)\s*$/im.exec(
    output,
  );
  return list
    ? AGY_EFFORT.filter((level) =>
        list[1]
          .toLowerCase()
          .split(/[^a-z]+/)
          .includes(level),
      )
    : [];
}
