// Fork policy: a stored `requireApiKey: false` opens /v1 at the PROXY layer,
// while the default/missing setting, an unreadable settings row and a
// proxied loopback request all stay closed. There is no env override —
// WaveBot authenticates with its own API key.
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
}));
vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));

const { proxy, __test__ } = await import("../../src/dashboardGuard.js");

// Host is not loopback and there is no trusted-peer header: a remote peer,
// which is what every WaveBot container-to-container call looks like.
function request(urlPath, headers = {}) {
  const u = new URL(`http://router.test${urlPath}`);
  return {
    nextUrl: { pathname: u.pathname, searchParams: u.searchParams },
    headers: new Headers({ host: "router.test", ...headers }),
    cookies: { get: vi.fn(() => undefined) },
    url: `http://router.test${urlPath}`,
  };
}

beforeEach(() => {
  mocks.getSettings.mockReset();
  mocks.validateApiKey.mockReset().mockResolvedValue(false);
  mocks.getConsistentMachineId.mockReset();
  mocks.verifyDashboardAuthToken.mockReset().mockResolvedValue(false);
  mocks.jsonResponse.mockClear();
});

afterEach(() => vi.unstubAllEnvs());

describe("proxy honors the fork's requireApiKey:false for /v1", () => {
  it("lets a remote keyless request through when requireApiKey is false", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: false, requireLogin: true });
    await expect(proxy(request("/v1/models"))).resolves.toBe(mocks.nextResponse);
    await expect(proxy(request("/v1/chat/completions"))).resolves.toBe(mocks.nextResponse);
  });

  it("demands a key when requireApiKey is true, missing or unreadable", async () => {
    for (const settings of [{ requireApiKey: true }, {}, null]) {
      mocks.getSettings.mockResolvedValue(settings);
      await expect(proxy(request("/v1/models"))).resolves.toEqual({
        status: 401,
        body: { error: "API key required for remote API access" },
      });
    }
    // DB failure: fall through to stock behavior, never open by accident.
    mocks.getSettings.mockRejectedValue(new Error("db down"));
    await expect(proxy(request("/v1/models"))).resolves.toEqual({
      status: 401,
      body: { error: "API key required for remote API access" },
    });
  });

  it("accepts a valid API key when required", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: true, requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(true);
    await expect(
      proxy(request("/v1/models", { authorization: "Bearer sk-test" }))
    ).resolves.toBe(mocks.nextResponse);
  });

  it("ignores LLM_ROUTER_REQUIRE_API_KEY=false", async () => {
    vi.stubEnv("LLM_ROUTER_REQUIRE_API_KEY", "false");
    mocks.getSettings.mockResolvedValue({ requireApiKey: true, requireLogin: true });
    await expect(proxy(request("/v1/models"))).resolves.toEqual({
      status: 401,
      body: { error: "API key required for remote API access" },
    });
  });

  it("treats a proxy-forwarded loopback request as remote", () => {
    vi.stubEnv("NODE_ENV", "development");
    const headers = new Headers({ host: "localhost" });
    expect(__test__.isLocalRequest({ headers })).toBe(true);
    headers.set("x-9r-via-proxy", "1");
    expect(__test__.isLocalRequest({ headers })).toBe(false);
  });

  it("accepts the env internal key on /v1 while still requiring keys otherwise", async () => {
    vi.stubEnv("WAVEBOT_FORK_API_KEY", "internal-router-secret");
    mocks.getSettings.mockResolvedValue({ requireApiKey: true, requireLogin: true });
    await expect(
      proxy(request("/v1/models", { authorization: "Bearer internal-router-secret" }))
    ).resolves.toBe(mocks.nextResponse);
    await expect(
      proxy(request("/v1/chat/completions", { authorization: "Bearer internal-router-secret" }))
    ).resolves.toBe(mocks.nextResponse);
    await expect(
      proxy(request("/v1/models", { authorization: "Bearer wrong-secret" }))
    ).resolves.toEqual({ status: 401, body: { error: "API key required for remote API access" } });
  });

  it("never lets the env internal key into the admin API", async () => {
    vi.stubEnv("WAVEBOT_FORK_API_KEY", "internal-router-secret");
    mocks.getSettings.mockResolvedValue({ requireApiKey: true, requireLogin: true });
    await expect(
      proxy(request("/api/keys", { authorization: "Bearer internal-router-secret" }))
    ).resolves.toEqual({ status: 401, body: { error: "Unauthorized" } });
  });
});
