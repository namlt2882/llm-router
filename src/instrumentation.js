export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    // Server-only: live CodeBuddy model metadata from /v3/config overlays the
    // static capabilities/levels tables; warm it in the background so chat
    // requests (which never hit /v1/models) see current limits too.
    const { installCodeBuddyMetadataSource } =
      await import("open-sse/providers/codebuddyMetadataOverride.js");
    installCodeBuddyMetadataSource();

    const { startModelCatalogSync, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
    startProviderModelSync();

    // Patch #20: daily capacity auto-detect scheduler. A scan failure must
    // never block boot — the stale-running rule recovers a crashed scan on a
    // later tick, so the only job here is to start the interval.
    try {
      const { ensureCapacityScheduler } = await import("@/lib/fork/capacity/scan.js");
      ensureCapacityScheduler();
    } catch (e) {
      console.warn("[CAPACITY] scheduler failed to start:", e?.message || e);
    }

    // 60s re-check of quota lanes the live collapse scheduled for reopening;
    // same fail-open shape as the capacity scheduler.
    try {
      const { ensureQuotaRecheckScheduler } = await import("@/lib/fork/capacity/quotaRecheck.js");
      ensureQuotaRecheckScheduler();
    } catch (e) {
      console.warn("[QUOTA-RECHECK] scheduler failed to start:", e?.message || e);
    }

    // 30s concurrency sampler feeding the Usage tab's Concurrency chart.
    try {
      const { ensureConcurrencyScheduler } = await import("@/lib/usage/concurrencySampler.js");
      ensureConcurrencyScheduler();
    } catch (e) {
      console.warn("[CONCURRENCY] scheduler failed to start:", e?.message || e);
    }

    // Patch #23: VND-per-USD floor rate for the credit price list; 6h refresh,
    // fail-open like the schedulers above.
    try {
      const { startFxRefreshLoop } = await import("@/lib/fx/fxRate.js");
      startFxRefreshLoop();
    } catch (e) {
      console.warn("[FX] refresh loop failed to start:", e?.message || e);
    }
  }
}
