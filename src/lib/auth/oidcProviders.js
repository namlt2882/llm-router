import { getSettings } from "@/lib/localDb";

export const WAVEBOT_PROVIDER_ID = "wavebot";
export const LEGACY_PROVIDER_ID = "oidc";

const DEFAULT_SCOPES = "openid profile email";
const DEFAULT_LEGACY_LABEL = "Sign in with OIDC";
const WAVEBOT_LABEL = "Sign in with WaveBot";

function trimTrailingSlashes(value) {
  return (value || "").trim().replace(/\/+$/, "");
}

function envValue(name) {
  return String(process.env[name] ?? "").trim();
}

/** Fork patch: WaveBot OIDC provider is configured when all three env vars are set.
 *  Read at call time (not import time) so tests and process restarts see changes. */
export function wavebotOidcConfigured() {
  return !!(
    trimTrailingSlashes(envValue("WAVEBOT_OIDC_ISSUER_URL")) &&
    envValue("WAVEBOT_OIDC_CLIENT_ID") &&
    envValue("WAVEBOT_OIDC_CLIENT_SECRET")
  );
}

export function isOidcConfigured(settings) {
  return !!(
    trimTrailingSlashes(settings?.oidcIssuerUrl) &&
    (settings?.oidcClientId || "").trim() &&
    (settings?.oidcClientSecret || "").trim()
  );
}

function wavebotProvider() {
  if (!wavebotOidcConfigured()) return null;
  return {
    id: WAVEBOT_PROVIDER_ID,
    label: WAVEBOT_LABEL,
    issuerUrl: trimTrailingSlashes(envValue("WAVEBOT_OIDC_ISSUER_URL")),
    clientId: envValue("WAVEBOT_OIDC_CLIENT_ID"),
    clientSecret: envValue("WAVEBOT_OIDC_CLIENT_SECRET"),
    scopes: DEFAULT_SCOPES,
    requiredPermissions: ["system.admin"],
  };
}

function legacyProvider(settings) {
  if (!["oidc", "both"].includes(settings?.authMode) || !isOidcConfigured(settings)) return null;
  const label = (settings.oidcLoginLabel || DEFAULT_LEGACY_LABEL).trim() || DEFAULT_LEGACY_LABEL;
  return {
    id: LEGACY_PROVIDER_ID,
    label,
    loginLabel: label,
    issuerUrl: trimTrailingSlashes(settings.oidcIssuerUrl),
    clientId: settings.oidcClientId.trim(),
    clientSecret: settings.oidcClientSecret.trim(),
    scopes: (settings.oidcScopes || DEFAULT_SCOPES).trim() || DEFAULT_SCOPES,
    requiredPermissions: [],
  };
}

/** Configured OIDC providers, env (WaveBot) first, then the legacy DB entry. */
export async function getOidcProviders() {
  const settings = await getSettings().catch(() => null);
  const providers = [];
  const wavebot = wavebotProvider();
  if (wavebot) providers.push(wavebot);
  const legacy = legacyProvider(settings);
  if (legacy) providers.push(legacy);
  return providers;
}

export async function getOidcProvider(id) {
  const providers = await getOidcProviders();
  return providers.find((provider) => provider.id === id) || null;
}

/** Public (non-secret) view of the configured providers for login pages/status. */
export async function listOidcProviderSummaries() {
  const providers = await getOidcProviders();
  return providers.map(({ id, label }) => ({ id, label }));
}
