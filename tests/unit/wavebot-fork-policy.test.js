import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mergeWithDefaults } from "../../src/lib/db/repos/settingsRepo.js";
import { SHOW_API_KEYS_UI, SHOW_TUNNEL_UI } from "../../src/lib/fork/exposureUi.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const endpointPage = readFileSync(
  path.join(repoRoot, "src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js"),
  "utf8",
);

describe("WaveBot fork policy", () => {
  // The router serves public clients too, so /v1 requires an API key by default.
  // WaveBot sends its own key via WAVEBOT_FORK_API_KEY (revised 2026-12-30).
  it("requires an API key by default", () => {
    expect(mergeWithDefaults({}).requireApiKey).toBe(true);
  });

  // Tunnel/Tailscale publish the endpoint beyond the compose network, so they
  // stay hidden; the API Keys card is visible because /v1 now requires a key.
  it("shows the API-key manager while keeping tunnel/tailscale hidden", () => {
    expect(SHOW_TUNNEL_UI).toBe(false);
    expect(SHOW_API_KEYS_UI).toBe(true);
    expect(endpointPage.split("SHOW_TUNNEL_UI && (").length - 1).toBeGreaterThanOrEqual(2);
    expect(endpointPage).toContain("SHOW_API_KEYS_UI && (");
    expect(endpointPage).not.toContain("SHOW_EXPOSURE_UI");
    for (const marker of ["Cloudflare Tunnel", "Tailscale", 'id="require-api-key"']) {
      expect(endpointPage).toContain(marker);
    }
  });
});
