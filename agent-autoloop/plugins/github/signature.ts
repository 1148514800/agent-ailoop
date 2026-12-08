import { createHmac, timingSafeEqual } from "node:crypto";

export function githubSigned(body: string | Buffer, secret: string, given: string) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/.test(given)) return false;
  const sign = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return timingSafeEqual(Buffer.from(given), Buffer.from(sign));
}
