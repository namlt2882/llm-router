// Best-effort "the catalog changed" signal for WaveBot.
//
// WaveBot reconciles its mirrored catalog when this job arrives, and also on a
// 5-minute pull. That makes this channel an optimization, never a dependency:
//   - no REDIS_URL  -> publishing is disabled and the router behaves as before;
//   - Redis down    -> the add is swallowed; the pull still reconciles;
//   - fork down     -> the mutation never happened in the first place.
// A mutation must never fail because this could not tell anyone about it, so
// every path here is fire-and-forget and wrapped.
//
// The debounce is in-process: a provider import writes dozens of rows in a
// burst, and one job is enough for WaveBot to rebuild its mirror.

const QUEUE_NAME = "llm-catalog";
const JOB_NAME = "catalog-changed";
const DEBOUNCE_MS = 500;
const GLOBAL_KEY = "__wavebotCatalogEvents";

const JOB_OPTS = {
  removeOnComplete: true,
  removeOnFail: 1000,
  attempts: 3,
  backoff: { type: "exponential", delay: 1000 },
};

function state() {
  if (!globalThis[GLOBAL_KEY]) {
    // globalThis so Next dev hot reload does not open a second Redis client.
    globalThis[GLOBAL_KEY] = {
      queue: null,
      initFailed: false,
      loggedError: false,
      timer: null,
      pendingReason: null,
      add: null,
    };
  }
  return globalThis[GLOBAL_KEY];
}

function logFirst(error) {
  const s = state();
  if (s.loggedError) return;
  s.loggedError = true;
  console.log(`[catalog-events] publish disabled: ${error?.message || error}`);
}

async function getQueue() {
  const s = state();
  if (s.queue) return s.queue;
  if (s.initFailed) return null;
  const url = (process.env.REDIS_URL || "").trim();
  if (!url) {
    s.initFailed = true;
    return null;
  }
  try {
    const [{ Queue }, { default: Redis }] = await Promise.all([import("bullmq"), import("ioredis")]);
    const connection = new Redis(url, { maxRetriesPerRequest: 1 });
    // ioredis re-emits every reconnect failure; without a listener Node treats
    // it as an unhandled error and kills the process.
    connection.on?.("error", () => {});
    s.queue = new Queue(QUEUE_NAME, { connection });
    return s.queue;
  } catch (error) {
    s.initFailed = true;
    logFirst(error);
    return null;
  }
}

async function flush() {
  const s = state();
  const reason = s.pendingReason;
  s.pendingReason = null;
  if (!reason) return;

  let add = s.add;
  if (!add) {
    const queue = await getQueue();
    if (!queue) return;
    add = (name, data, opts) => queue.add(name, data, opts);
  }
  try {
    await add(JOB_NAME, { reason, at: Date.now() }, JOB_OPTS);
  } catch (error) {
    logFirst(error);
  }
}

/** Ask WaveBot to re-read the catalog. Never throws, never blocks the caller. */
export function scheduleCatalogChange(reason) {
  const s = state();
  s.pendingReason = typeof reason === "string" && reason.trim() ? reason : "changed";
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    void flush();
  }, DEBOUNCE_MS);
  s.timer.unref?.();
}

/** Test-only: drop the singleton and, optionally, inject a fake `add`. */
export function __resetCatalogEventsForTests(overrides = {}) {
  const s = state();
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.pendingReason = null;
  s.queue = null;
  s.initFailed = false;
  s.loggedError = false;
  s.add = overrides.add ?? null;
}

/** Test-only: run the debounced publish now. */
export async function __drainForTests() {
  const s = state();
  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }
  await flush();
}
