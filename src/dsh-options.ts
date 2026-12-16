import { DSH_NATIVE, type DshCatalogEntry } from "../shared/router.ts";

export function providerLabel(item: Pick<DshCatalogEntry, "profile" | "id" | "reason">) {
  if (item.profile !== DSH_NATIVE) return item.profile + " · " + item.id + (item.reason ? "（不兼容）" : "");
  if (item.id === "deepseek-account") return "DeepSeek 官方账号" + (item.reason ? "（未登录）" : "（已检测到登录记录）");
  return "DeepSeek 官方 API Key" + (item.reason ? "（未配置）" : "（已配置）");
}

export function modelLabel(route: DshCatalogEntry, id: string) {
  if (route.profile !== DSH_NATIVE) return id;
  return id === "deepseek-flash" ? "DeepSeek V4.1 Flash · " + id : "DeepSeek V4 Pro · " + id;
}

export function nativeHint(route: DshCatalogEntry) {
  return (route.id === "deepseek-account" ? "使用本机 DSH 账号登录，无需填写 API Key。" : "使用本机 DSH 的 DEEPSEEK_API_KEY。") +
    "模型来自 DSH 内置目录，实际可用性和额度以官方服务为准。";
}
