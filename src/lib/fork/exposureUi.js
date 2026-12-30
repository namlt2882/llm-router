/**
 * WaveBot fork policy (docs/wavebot-patches.md): Tunnel/Tailscale publish the
 * endpoint beyond the compose network, so they stay hidden. The API Keys card
 * is visible because /v1 requires an API key (revised 2026-12-30).
 */
export const SHOW_TUNNEL_UI = false;
export const SHOW_API_KEYS_UI = true;
