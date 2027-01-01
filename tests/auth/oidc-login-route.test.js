import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const mocks = vi.hoisted(() => ({
  cookiejar: new Map(),
  getSettings: vi.fn(),
  currentRequest: { value: null },
  cookieStore: {
    get: vi.fn((name) => {
      const value = mocks.cookiejar.get(name);
      return value === undefined ? undefined : { value };
    }),
    set: vi.fn((name, value) => {
      mocks.cookiejar.set(name, value);
    }),
    delete: vi.fn((name) => {
      mocks.cookiejar.delete(name);
    }),
  },
}));

vi.mock("next/server", () => {
  class RedirectResponse {
    constructor(url) {
      this.status = 307;
      this.url = url;
      this.headers = new Headers({ location: url });
    }
  }
  return {
    NextResponse: {
      redirect: vi.fn((url) => new RedirectResponse(url)),
      json: vi.fn((body, init) => ({ status: init?.status || 200, body, headers: init?.headers || {} })),
    },
  };
});

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => mocks.cookieStore),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("@/lib/auth/dashboardSession", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    shouldUseSecureCookie: vi.fn(() => false),
  };
});

vi.mock("@/dashboardGuard", () => ({
  isLocalRequest: vi.fn(() => true),
}));

const startRoute = await import("../../src/app/api/auth/oidc/start/route.js");
const callbackRoute = await import("../../src/app/api/auth/oidc/callback/route.js");
const loginRoute = await import("../../src/app/api/auth/login/route.js");
const modeRoute = await import("../../src/app/api/auth/mode/route.js");
const statusRoute = await import("../../src/app/api/auth/status/route.js");
const { getDashboardAuthSession } = await import("../../src/lib/auth/dashboardSession.js");

const WAVEBOT_ENV = {
  WAVEBOT_OIDC_ISSUER_URL: "https://bot.example",
  WAVEBOT_OIDC_CLIENT_ID: "llm-router",
  WAVEBOT_OIDC_CLIENT_SECRET: "secret",
};

const DISCOVERY = {
  issuer: "https://bot.example",
  authorization_endpoint: "https://bot.example/api/oidc/authorize",
  token_endpoint: "https://bot.example/api/oidc/token",
  jwks_uri: "https://bot.example/api/oidc/jwks",
};

function makeRequest(path, method = "GET", body) {
  const url = `http://router.test${path}`;
  const req = {
    url,
    method,
    nextUrl: new URL(url),
    headers: new Headers({ host: "router.test" }),
    json: async () => body,
  };
  mocks.currentRequest.value = req;
  return req;
}

let keyPair;
let publicJwk;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.cookiejar.clear();
  mocks.getSettings.mockResolvedValue({ authMode: "password", requireLogin: true });
  // Vite's test env defines BASE_URL="/", which is truthy and would make
  // getPublicOrigin return "" — clear it so the Host header is used.
  vi.stubEnv("BASE_URL", "");
  for (const [key, value] of Object.entries(WAVEBOT_ENV)) vi.stubEnv(key, value);

  keyPair = await generateKeyPair("RS256");
  publicJwk = await exportJWK(keyPair.publicKey);
  publicJwk.kid = "wavebot-1";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  global.fetch = vi.fn(async (input) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return new Response(JSON.stringify(DISCOVERY), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/api/oidc/jwks")) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/api/oidc/token")) {
      return new Response(JSON.stringify({ access_token: "at", token_type: "Bearer", id_token: mocks.issuedIdToken }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function issueIdToken(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: "user-1",
    email: "admin@example.com",
    name: "Admin",
    preferred_username: "admin@example.com",
    nonce: mocks.cookiejar.get("oidc_nonce"),
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "wavebot-1" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .setIssuer("https://bot.example")
    .setAudience("llm-router")
    .sign(keyPair.privateKey);
}

describe("GET /api/auth/oidc/start", () => {
  it("redirects to the WaveBot authorization endpoint and sets the provider cookie", async () => {
    const res = await startRoute.GET(makeRequest("/api/auth/oidc/start?provider=wavebot"));

    expect(res.status).toBe(307);
    const location = new URL(res.url);
    expect(location.origin).toBe("https://bot.example");
    expect(location.pathname).toBe("/api/oidc/authorize");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("client_id")).toBe("llm-router");
    expect(location.searchParams.get("redirect_uri")).toBe("http://router.test/api/auth/oidc/callback");
    expect(location.searchParams.get("scope")).toBe("openid profile email");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("nonce")).toBeTruthy();
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(mocks.cookiejar.get("oidc_provider")).toBe("wavebot");
    expect(mocks.cookiejar.get("oidc_state")).toBe(location.searchParams.get("state"));
    expect(mocks.cookiejar.get("oidc_nonce")).toBe(location.searchParams.get("nonce"));
    expect(mocks.cookiejar.get("oidc_code_verifier")).toBeTruthy();
  });

  it("defaults to the first configured provider when no provider is named", async () => {
    const res = await startRoute.GET(makeRequest("/api/auth/oidc/start"));
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("https://bot.example/api/oidc/authorize");
    expect(mocks.cookiejar.get("oidc_provider")).toBe("wavebot");
  });

  it("redirects to login with an error for an unknown provider", async () => {
    const res = await startRoute.GET(makeRequest("/api/auth/oidc/start?provider=nope"));
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login?error=oidc_not_configured");
  });
});

describe("GET /api/auth/oidc/callback", () => {
  async function beginProviderFlow(providerId = "wavebot") {
    mocks.cookiejar.set("oidc_state", "state-1");
    mocks.cookiejar.set("oidc_nonce", "nonce-1");
    mocks.cookiejar.set("oidc_code_verifier", "verifier-1");
    mocks.cookiejar.set("oidc_provider", providerId);
    return callbackRoute.GET(makeRequest(`/api/auth/oidc/callback?code=code-1&state=state-1`));
  }

  it("redirects to not_authorized and sets no auth cookie when system.admin is missing", async () => {
    mocks.issuedIdToken = await issueIdToken({ permissions: ["other.permission"] });

    const res = await beginProviderFlow();

    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login?error=not_authorized");
    expect(mocks.cookiejar.has("auth_token")).toBe(false);
    expect(mocks.cookiejar.has("oidc_provider")).toBe(false);
    expect(mocks.cookiejar.has("oidc_state")).toBe(false);
  });

  function setFlowCookies(providerId = "wavebot") {
    mocks.cookiejar.set("oidc_state", "state-1");
    mocks.cookiejar.set("oidc_nonce", "nonce-1");
    mocks.cookiejar.set("oidc_code_verifier", "verifier-1");
    mocks.cookiejar.set("oidc_provider", providerId);
  }

  function expectFlowCookiesCleared() {
    expect(mocks.cookiejar.has("oidc_state")).toBe(false);
    expect(mocks.cookiejar.has("oidc_nonce")).toBe(false);
    expect(mocks.cookiejar.has("oidc_code_verifier")).toBe(false);
    expect(mocks.cookiejar.has("oidc_provider")).toBe(false);
    expect(mocks.cookiejar.has("auth_token")).toBe(false);
  }

  it("clears the OIDC flow cookies when the provider returns an error", async () => {
    setFlowCookies();
    const res = await callbackRoute.GET(
      makeRequest("/api/auth/oidc/callback?error=access_denied"),
    );
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login?error=access_denied");
    expectFlowCookiesCleared();
  });

  it("clears the OIDC flow cookies when code or state is missing", async () => {
    setFlowCookies();
    const res = await callbackRoute.GET(
      makeRequest("/api/auth/oidc/callback?state=state-1"),
    );
    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/login?error=oidc_missing_code");
    expectFlowCookiesCleared();
  });

  it("sets the WaveBot auth cookie when system.admin is present", async () => {
    mocks.issuedIdToken = await issueIdToken({ permissions: ["system.admin", "system.inspect"] });

    const res = await beginProviderFlow();

    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/dashboard");
    const token = mocks.cookiejar.get("auth_token");
    expect(token).toBeTruthy();
    const session = await getDashboardAuthSession(token);
    expect(session).toMatchObject({
      authenticated: true,
      oidc: true,
      oidcEmail: "admin@example.com",
      oidcProvider: "wavebot",
      oidcSub: "user-1",
    });
    expect(mocks.cookiejar.has("oidc_provider")).toBe(false);
  });

  it("keeps legacy oidc login working without permissions requirement", async () => {
    vi.stubEnv("WAVEBOT_OIDC_ISSUER_URL", "");
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_ID", "");
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_SECRET", "");
    mocks.getSettings.mockResolvedValue({
      authMode: "oidc",
      oidcIssuerUrl: "https://bot.example",
      oidcClientId: "llm-router",
      oidcClientSecret: "secret",
    });
    mocks.cookiejar.set("oidc_state", "state-1");
    mocks.cookiejar.set("oidc_nonce", "nonce-1");
    mocks.cookiejar.set("oidc_code_verifier", "verifier-1");
    mocks.issuedIdToken = await issueIdToken({});

    const res = await callbackRoute.GET(makeRequest("/api/auth/oidc/callback?code=code-1&state=state-1"));

    expect(res.status).toBe(307);
    expect(String(res.url)).toContain("/dashboard");
    const session = await getDashboardAuthSession(mocks.cookiejar.get("auth_token"));
    expect(session).toMatchObject({ oidc: true, oidcProvider: "oidc" });
  });
});

describe("POST /api/auth/login", () => {
  it("returns 403 wavebot_auth_required when WaveBot OIDC env is configured", async () => {
    const req = makeRequest("/api/auth/login", "POST", { password: "123456" });
    const res = await loginRoute.POST(req);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("wavebot_auth_required");
  });

  it("still accepts the password when WaveBot OIDC env is not configured", async () => {
    vi.stubEnv("WAVEBOT_OIDC_ISSUER_URL", "");
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_ID", "");
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_SECRET", "");
    const req = makeRequest("/api/auth/login", "POST", { password: "123456" });
    req.headers = new Headers({ host: "router.test", origin: "http://localhost:20128" });
    const res = await loginRoute.POST(req);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describe("auth mode and status providers", () => {
  it("mode reports wavebot and the provider list", async () => {
    const res = await modeRoute.GET();
    expect(res.body.wavebot).toBe(true);
    expect(res.body.providers).toEqual([{ id: "wavebot", label: "Sign in with WaveBot" }]);
    expect(res.headers["Cache-Control"]).toBe("no-store");
  });

  it("status exposes providers", async () => {
    mocks.getSettings.mockResolvedValue({
      requireLogin: true,
      authMode: "oidc",
      oidcIssuerUrl: "https://idp.example",
      oidcClientId: "legacy",
      oidcClientSecret: "s",
      oidcLoginLabel: "Corp SSO",
    });
    const res = await statusRoute.GET();
    expect(res.body.providers).toEqual([
      { id: "wavebot", label: "Sign in with WaveBot" },
      { id: "oidc", label: "Corp SSO" },
    ]);
  });
});
