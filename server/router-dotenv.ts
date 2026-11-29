import { parseEnv } from "node:util";
import { RouterError } from "./router.ts";

const invalid = () => new RouterError(409, ".env.local 的格式无法安全编辑，请检查是否有不完整或重复的 AI 配置。");

export function editRouterEnv(raw: string, updates: Record<string, string>, managed = Object.keys(updates)) {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split("\n");
  const found = new Set<string>();
  const keys = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:#.*)?\r?$/.test(line)) continue;
    const assignment = /^([ \t]*(?:export[ \t]+)?([a-zA-Z_][a-zA-Z0-9_]*)[ \t]*=[ \t]*)(.*?)(\r?)$/.exec(line);
    if (!assignment) throw invalid();
    const [, prefix, name, value, carriage] = assignment;
    if (keys.has(name) && managed.includes(name)) throw invalid();
    keys.add(name);
    const quote = /^[\x22\x27\x60]/.test(value) ? value[0] : "";
    let end = i;
    let suffix: string;
    if (quote) {
      let stop = value.indexOf(quote, 1);
      while (stop < 0 && end + 1 < lines.length) stop = lines[++end].indexOf(quote);
      if (stop < 0) throw invalid();
      suffix = end === i ? value.slice(stop + 1) + carriage : lines[end].slice(stop + 1);
      if (!/^[ \t]*(?:#.*)?\r?$/.test(suffix)) throw invalid();
    } else {
      const comment = value.indexOf("#");
      const bare = comment < 0 ? value : value.slice(0, comment);
      suffix = bare.slice(bare.trimEnd().length) + (comment < 0 ? "" : value.slice(comment)) + carriage;
    }
    if (Object.hasOwn(updates, name)) {
      if (found.has(name)) throw invalid();
      found.add(name);
      lines.splice(i, end - i + 1, prefix + quoteValue(updates[name]) + suffix);
    } else i = end;
  }
  const old = parseEnv(raw);
  if (Object.keys(old).some((key) => !keys.has(key)) || [...keys].some((key) => !Object.hasOwn(old, key))) throw invalid();
  let result = lines.join("\n");
  for (const [key, value] of Object.entries(updates)) {
    if (found.has(key)) continue;
    if (result && !result.endsWith("\n")) result += eol;
    result += key + "=" + quoteValue(value) + eol;
  }
  const parsed = parseEnv(result);
  if (Object.entries(updates).some(([name, value]) => parsed[name] !== value) ||
      Object.entries(old).some(([name, value]) => !Object.hasOwn(updates, name) && parsed[name] !== value)) throw invalid();
  return result;
}

function quoteValue(value: string) {
  // Node's dotenv parser does not support escaping an arbitrary matching quote.
  for (const option of [value, "'" + value + "'", '"' + value + '"', String.fromCharCode(96) + value + String.fromCharCode(96)]) {
    const safeBare = !/^[\x22\x27\x60]|#/.test(option);
    const quote = option[0];
    const safeQuoted = /^[\x22\x27\x60]/.test(option) && option.at(-1) === quote && !option.slice(1, -1).includes(quote);
    if ((safeBare || safeQuoted) && parseEnv("VALUE=" + option).VALUE === value) return option;
  }
  throw new RouterError(400, "配置值包含无法安全保存的字符。");
}
