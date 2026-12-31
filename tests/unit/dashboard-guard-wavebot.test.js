// WaveBot OIDC mode replaces the old ticket exchange: the router's own login
// page starts the OIDC flow, so no /dashboard path is exempt from the cookie
// gate any more. `WAVEBOT_OIDC_*` set also pins `requireLogin=false` shut.
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  redirect: vi.fn((url) => ({ status: 307, url }),
  ),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: mocks.redirect,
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

const { proxy } = await import("../../src/dashboardGuard.js");

function request(urlPath) {
  // NextRequest.nextUrl.pathname never carries the query string.
  const u = new URL(`http://router.test${urlPath}`);
  const pathname = u.pathname;
  return {
    nextUrl: { pathname, searchParams: u.searchParams },
    headers: new Headers({ host: "router.test" }),
    cookies: { get: vi.fn(() => undefined) },
    url: `http://router.test${urlPath}`,
  };
}

beforeEach(() => {
  mocks.getSettings.mockReset().mockResolvedValue({ requireLogin: true });
  mocks.verifyDashboardAuthToken.mockReset().mockResolvedValue(false);
  mocks.redirect.mockClear();
});

afterEach(() => vi.unstubAllEnvs());

const WAVEBOT_OIDC_ENV = {
  WAVEBOT_OIDC_ISSUER_URL: "https://bot.example",
  WAVEBOT_OIDC_CLIENT_ID: "llm-router",
  WAVEBOT_OIDC_CLIENT_SECRET: "secret",
};

function stubWavebotOidc() {
  for (const [key, value] of Object.entries(WAVEBOT_OIDC_ENV)) vi.stubEnv(key, value);
}

describe("WaveBot OIDC mode guard", () => {
  it("redirects the retired ticket path to /login without a cookie", async () => {
    const res = await proxy(request("/dashboard/auth/ticket?ticket=t"));
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login");
  });

  it("still redirects an unauthenticated dashboard visit to /login", async () => {
    const res = await proxy(request("/dashboard"));
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login");
  });

  it("publishes the auth mode route", async () => {
    vi.stubEnv("WAVEBOT_OIDC_ISSUER_URL", "");
    const res = await proxy(request("/api/auth/mode"));
    expect(res).toBe(mocks.nextResponse);
  });
});

describe("requireLogin=false does not open a WaveBot-OIDC-gated router", () => {
  beforeEach(() => mocks.getSettings.mockResolvedValue({ requireLogin: false }));

  it("still sends an unauthenticated /dashboard visit to /login in WaveBot mode", async () => {
    stubWavebotOidc();
    const res = await proxy(request("/dashboard"));
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login");
  });

  it("still refuses an unauthenticated provider API call in WaveBot mode", async () => {
    stubWavebotOidc();
    const res = await proxy(request("/api/providers"));
    expect(res.status).toBe(401);
  });

  it("keeps stock behaviour outside WaveBot mode (the toggle still works)", async () => {
    vi.stubEnv("WAVEBOT_OIDC_ISSUER_URL", "");
    expect(await proxy(request("/dashboard"))).toBe(mocks.nextResponse);
  });
});

describe("fork admin API through the guard (patch #18)", () => {
  const withHeaders = (urlPath, headers) => {
    const r = request(urlPath);
    r.headers = new Headers({ host: "router.test", ...headers });
    return r;
  };

  it("lets the fork admin bearer reach /api/fork/limits without a cookie", async () => {
    vi.stubEnv("WAVEBOT_FORK_ADMIN_TOKEN", "fork-secret");
    const res = await proxy(withHeaders("/api/fork/limits", { authorization: "Bearer fork-secret" }));
    expect(res).toBe(mocks.nextResponse);
  });

  it("lets the fork admin bearer reach /api/fork/load", async () => {
    vi.stubEnv("WAVEBOT_FORK_ADMIN_TOKEN", "fork-secret");
    const res = await proxy(withHeaders("/api/fork/load", { authorization: "Bearer fork-secret" }));
    expect(res).toBe(mocks.nextResponse);
  });

  it("still refuses a wrong bearer and an anonymous call with 401", async () => {
    vi.stubEnv("WAVEBOT_FORK_ADMIN_TOKEN", "fork-secret");
    expect((await proxy(withHeaders("/api/fork/limits", { authorization: "Bearer nope" }))).status).toBe(401);
    expect((await proxy(request("/api/fork/limits"))).status).toBe(401);
  });

  it("an unset token never matches an empty bearer", async () => {
    vi.stubEnv("WAVEBOT_FORK_ADMIN_TOKEN", "");
    expect((await proxy(withHeaders("/api/fork/limits", { authorization: "Bearer " }))).status).toBe(401);
  });
});
