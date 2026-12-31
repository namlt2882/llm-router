import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

const {
  wavebotOidcConfigured,
  getOidcProviders,
  getOidcProvider,
} = await import("../../src/lib/auth/oidcProviders.js");
const { getOidcRuntimeConfig } = await import("../../src/lib/auth/oidc.js");

const WAVEBOT_ENV = {
  WAVEBOT_OIDC_ISSUER_URL: "https://bot.example/",
  WAVEBOT_OIDC_CLIENT_ID: "llm-router",
  WAVEBOT_OIDC_CLIENT_SECRET: "secret",
};

const LEGACY_SETTINGS = {
  authMode: "oidc",
  oidcIssuerUrl: "https://idp.example",
  oidcClientId: "legacy-client",
  oidcClientSecret: "legacy-secret",
  oidcLoginLabel: "Sign in with Corp SSO",
  oidcScopes: "openid email",
};

function stubWavebotEnv(overrides = {}) {
  const env = { ...WAVEBOT_ENV, ...overrides };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

beforeEach(() => {
  mocks.getSettings.mockReset().mockResolvedValue({ authMode: "password", requireLogin: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("wavebotOidcConfigured", () => {
  it("requires all three env values", () => {
    stubWavebotEnv();
    expect(wavebotOidcConfigured()).toBe(true);

    vi.stubEnv("WAVEBOT_OIDC_CLIENT_SECRET", "");
    expect(wavebotOidcConfigured()).toBe(false);
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_SECRET", "secret");
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_ID", "  ");
    expect(wavebotOidcConfigured()).toBe(false);
    vi.stubEnv("WAVEBOT_OIDC_CLIENT_ID", "llm-router");
    vi.stubEnv("WAVEBOT_OIDC_ISSUER_URL", "");
    expect(wavebotOidcConfigured()).toBe(false);
  });
});

describe("getOidcProviders", () => {
  it("lists WaveBot first with its required permission when env is configured", async () => {
    stubWavebotEnv();
    mocks.getSettings.mockResolvedValue(LEGACY_SETTINGS);

    const providers = await getOidcProviders();

    expect(providers.map((p) => p.id)).toEqual(["wavebot", "oidc"]);
    expect(providers[0]).toEqual({
      id: "wavebot",
      label: "Sign in with WaveBot",
      issuerUrl: "https://bot.example",
      clientId: "llm-router",
      clientSecret: "secret",
      scopes: "openid profile email",
      requiredPermissions: ["system.admin"],
    });
    expect(providers[1]).toMatchObject({
      id: "oidc",
      label: "Sign in with Corp SSO",
      issuerUrl: "https://idp.example",
      clientId: "legacy-client",
      clientSecret: "legacy-secret",
      scopes: "openid email",
      requiredPermissions: [],
    });
  });

  it("lists only the legacy oidc entry when env is unset", async () => {
    mocks.getSettings.mockResolvedValue(LEGACY_SETTINGS);

    const providers = await getOidcProviders();

    expect(providers).toHaveLength(1);
    expect(providers[0].id).toBe("oidc");
    expect(providers[0].requiredPermissions).toEqual([]);
  });

  it("lists the WaveBot entry even when authMode is password", async () => {
    stubWavebotEnv();

    const providers = await getOidcProviders();

    expect(providers.map((p) => p.id)).toEqual(["wavebot"]);
  });

  it("returns an empty list when neither env nor legacy settings are configured", async () => {
    expect(await getOidcProviders()).toEqual([]);
  });

  it("never lists legacy oidc when authMode is password even if oidc fields exist", async () => {
    mocks.getSettings.mockResolvedValue({ ...LEGACY_SETTINGS, authMode: "password" });
    expect(await getOidcProviders()).toEqual([]);
  });
});

describe("getOidcProvider / getOidcRuntimeConfig", () => {
  it("resolves a named provider and null for an unknown id", async () => {
    stubWavebotEnv();
    const provider = await getOidcProvider("wavebot");
    expect(provider).toMatchObject({ id: "wavebot", clientId: "llm-router" });
    expect(await getOidcProvider("nope")).toBeNull();
  });

  it("getOidcRuntimeConfig resolves the requested provider", async () => {
    stubWavebotEnv();
    const config = await getOidcRuntimeConfig("wavebot");
    expect(config).toMatchObject({
      id: "wavebot",
      issuerUrl: "https://bot.example",
      clientId: "llm-router",
      clientSecret: "secret",
      scopes: "openid profile email",
      requiredPermissions: ["system.admin"],
    });
  });

  it("getOidcRuntimeConfig defaults to the legacy oidc provider", async () => {
    stubWavebotEnv();
    expect(await getOidcRuntimeConfig()).toBeNull();

    mocks.getSettings.mockResolvedValue(LEGACY_SETTINGS);
    expect(await getOidcRuntimeConfig()).toMatchObject({ id: "oidc", loginLabel: "Sign in with Corp SSO" });
  });
});
