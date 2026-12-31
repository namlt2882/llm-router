import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INTERNAL_API_KEY_ENV,
  getInternalApiKey,
  isValidInternalApiKey,
} from "../../src/shared/utils/internalApiKey.js";

const dbMocks = vi.hoisted(() => ({ validateApiKey: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  validateApiKey: dbMocks.validateApiKey,
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
}));

const { isValidApiKey } = await import("../../src/sse/services/auth.js");

beforeEach(() => {
  dbMocks.validateApiKey.mockReset().mockResolvedValue(false);
});
afterEach(() => vi.unstubAllEnvs());

describe("internal env API key", () => {
  it("accepts the exact env value and trims surrounding env whitespace", () => {
    vi.stubEnv(INTERNAL_API_KEY_ENV, "  s3cret-internal  ");
    expect(getInternalApiKey()).toBe("s3cret-internal");
    expect(isValidInternalApiKey("s3cret-internal")).toBe(true);
  });

  it("rejects wrong, empty and non-string input", () => {
    vi.stubEnv(INTERNAL_API_KEY_ENV, "s3cret-internal");
    expect(isValidInternalApiKey("wrong")).toBe(false);
    expect(isValidInternalApiKey("")).toBe(false);
    expect(isValidInternalApiKey(null)).toBe(false);
    expect(isValidInternalApiKey(undefined)).toBe(false);
  });

  it("never matches when the env is unset or blank", () => {
    vi.stubEnv(INTERNAL_API_KEY_ENV, "");
    expect(isValidInternalApiKey("")).toBe(false);
    expect(isValidInternalApiKey("anything")).toBe(false);
    vi.stubEnv(INTERNAL_API_KEY_ENV, "   ");
    expect(isValidInternalApiKey("   ")).toBe(false);
  });

  it("sse isValidApiKey accepts the internal key before consulting the DB", async () => {
    vi.stubEnv(INTERNAL_API_KEY_ENV, "s3cret-internal");
    await expect(isValidApiKey("s3cret-internal")).resolves.toBe(true);
    expect(dbMocks.validateApiKey).not.toHaveBeenCalled();
    await expect(isValidApiKey("wrong")).resolves.toBe(false);
    expect(dbMocks.validateApiKey).toHaveBeenCalledWith("wrong");
  });
});
