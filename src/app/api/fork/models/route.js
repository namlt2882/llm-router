import { NextResponse } from "next/server";
import { assertForkAdmin } from "@/lib/forkAdminAuth";
import { buildCatalogPayload } from "@/lib/modelCatalog/catalogPayload.js";

const NO_STORE = { "Cache-Control": "no-store" };
const TTL_MS = 60_000;

let cached = { at: 0, payload: null };
let inFlight = null;

/** Test-only: the cache is module state, so each test starts from empty. */
export function __resetCatalogCacheForTests() {
  cached = { at: 0, payload: null };
  inFlight = null;
}

// Building the catalog walks every provider, and a live resolver can take
// seconds, so a burst of sync triggers must share one build. A stale payload
// is always preferable to a failed sync when a refresh throws — WaveBot's
// version shortcut will simply see the same version twice.
function refresh() {
  if (!inFlight) {
    inFlight = buildCatalogPayload()
      .then((payload) => {
        cached = { at: Date.now(), payload };
        return payload;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

async function servedCatalog(force) {
  const fresh = cached.payload && Date.now() - cached.at < TTL_MS;
  if (!force && fresh) return cached.payload;
  try {
    return await refresh();
  } catch (error) {
    if (cached.payload) return { ...cached.payload, stale: true };
    throw error;
  }
}

// Fork patch: one normalized, versioned catalog for WaveBot to mirror.
export async function GET(request) {
  if (!(await assertForkAdmin(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const force = new URL(request.url).searchParams.get("refresh") === "1";
  try {
    const payload = await servedCatalog(force);
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "catalog unavailable" },
      { status: 503, headers: NO_STORE },
    );
  }
}
