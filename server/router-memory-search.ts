// Small project vocabulary bridges common paraphrases without an embedding service.
const synonyms = [
  ["npc", "非玩家角色", "游戏角色", "角色"],
  ["自己思考", "自主思考", "自主决策", "自主行动", "角色决策"],
  ["手机", "移动端", "移动设备", "mobile"],
  ["中文界面", "汉化", "本地化", "中文交互", "界面中文"],
  ["中控台", "控制台", "console", "ailoop"],
  ["模型路由", "选模", "模型选择", "router"],
  ["事件订阅", "订阅事件", "webhook"],
  ["github ci", "ci验收", "ci 验收", "持续集成", "流水线"],
];
const filler = /上一次|上次|那一个|那个|那项|之前|帮我|请问|怎么样了|做得怎么样了|进展|开发任务|任务|的功能|怎么样|如何|关于|请|最近|这周|本周|上周|今天|昨天|前天/g;

export function memoryTerms(input: string): string[] {
  const text = input.toLowerCase().normalize("NFKC");
  const expanded = synonyms.filter((group) => group.some((name) => text.includes(name))).flat();
  const chunks = text.replace(filler, " ").match(/[\p{Script=Han}]+|[a-z0-9][a-z0-9_-]+/gu) ?? [];
  const terms = chunks.flatMap((chunk) => {
    if (!/\p{Script=Han}/u.test(chunk)) return /^t\d+$/.test(chunk) ? [] : [chunk];
    if (chunk.length < 2) return [];
    const pairs = Array.from({ length: chunk.length - 1 }, (_, index) => chunk.slice(index, index + 2));
    return chunk.length <= 7 ? [chunk, ...pairs] : pairs;
  });
  return [...new Set([...expanded, ...terms])].slice(0, 26);
}

export function memoryDates(input: string, now = new Date()): [number, number] | undefined {
  const parse = (text: string) => {
    const stamp = new Date(text + "T00:00:00");
    const [year, month, day] = text.split("-").map(Number);
    return stamp.getFullYear() === year && stamp.getMonth() + 1 === month && stamp.getDate() === day ? stamp : undefined;
  };
  const add = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  const match = /(\d{4}-\d{2}-\d{2})(?:\s*(?:至|到|~)\s*(\d{4}-\d{2}-\d{2}))?/u.exec(input);
  if (match) {
    const from = parse(match[1]);
    const end = parse(match[2] ?? match[1]);
    if (from && end && +from <= +end) return [+from, +add(end, 1)];
  }
  if (/上周|本周|这周/u.test(input)) {
    const start = add(now, -((now.getDay() + 6) % 7) - (/上周/u.test(input) ? 7 : 0));
    return [+start, +add(start, 7)];
  }
  const offset = /前天/u.test(input) ? -2 : /昨天/u.test(input) ? -1 : /今天/u.test(input) ? 0 : undefined;
  if (offset !== undefined) return [+add(now, offset), +add(now, offset + 1)];
}

export const normalizedProject = (name: string) => name.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");
