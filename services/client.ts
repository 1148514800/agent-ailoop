import { randomBytes } from "node:crypto";
import { address, mac, ports, token } from "./config.ts";
import { jsonResponse } from "../watchdog/monitor.ts";

export async function managerRequest<T>(path: string, body?: object) {
  const method = body ? "POST" : "GET";
  const at = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const secret = token();
  const response = await fetch(address(ports.manager) + path, {
    method, redirect: "error", signal: AbortSignal.timeout(body ? 45000 : 7000),
    headers: { "x-autoloop-at": at, "x-autoloop-nonce": nonce,
      "x-autoloop-signature": mac(secret, method, path, at, nonce, JSON.stringify(body ?? null)),
      ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const value = await jsonResponse<T & { error?: string }>(new Response(response.body), 1024 * 1024);
  if (!response.ok) throw Error(value.error ?? "无法访问本地服务管理器。");
  return value as T;
}
