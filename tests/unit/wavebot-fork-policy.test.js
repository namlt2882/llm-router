import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mergeWithDefaults } from "../../src/lib/db/repos/settingsRepo.js";
import { SHOW_EXPOSURE_UI } from "../../src/lib/fork/exposureUi.js";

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

  // The Endpoint page's exposure tools publish the endpoint beyond the
  // compose network — exactly what the WaveBot topology must not do. They
  // stay out of the UI entirely; flip SHOW_EXPOSURE_UI only when deploying
  // 9Router standalone.
  it("gates the tunnel, tailscale and API-key surfaces off", () => {
    expect(SHOW_EXPOSURE_UI).toBe(false);
    // three separate gates: the Tunnel+Tailscale rows, the post-row exposure
    // banners/option, and the API Keys card
    expect(endpointPage.split("SHOW_EXPOSURE_UI && (").length - 1).toBeGreaterThanOrEqual(3);
    for (const marker of ["Cloudflare Tunnel", "Tailscale", 'id="require-api-key"']) {
      expect(endpointPage).toContain(marker);
    }
  });
});
