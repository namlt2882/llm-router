import { createHash, timingSafeEqual } from "node:crypto";

export const INTERNAL_API_KEY_ENV = "WAVEBOT_FORK_API_KEY";

export function getInternalApiKey() {
  return (process.env[INTERNAL_API_KEY_ENV] ?? "").trim();
}

export function isValidInternalApiKey(presented) {
  const expected = getInternalApiKey();
  if (!expected || typeof presented !== "string" || !presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
