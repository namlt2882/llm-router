import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("open-sse/providers/registry/index.js", () => ({
  default: [
    {
      id: "glm",
      transports: [
        { format: "openai", baseUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions", auth: { combined: true, header: "Authorization", scheme: "bearer" } },
        { format: "claude", baseUrl: "https://api.z.ai/api/anthropic/v1/messages" },
      ],
    },
    { id: "nogpt", transports: [{ format: "claude", baseUrl: "https://x/api/messages" }] },
    {
      id: "commandcode",
      transport: { format: "commandcode", baseUrl: "https://api.commandcode.ai/alpha/generate" },
    },
  ],
}));

const { rampLevels, probeConnectionModel, makeDefaultDispatch } = await import("../../src/lib/fork/capacity/probe.js");

// Fake upstream: every call in a level is in flight together (the sync
// prefix of each dispatch runs before the first await resumes), so the
// position a call sees IS its 1-based concurrency. `fail(position)` lets a
// test shape what over-limit looks like.
const fakeUpstream = ({ limit = Infinity, fail }) => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const dispatch = async () => {
    calls += 1;
    active += 1;
    const position = active;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    if (position > limit) return fail ? fail(position) : { ok: false, status: 429, bodyText: "rate limit" };
    return { ok: true };
  };
  dispatch.peak = () => peak;
  dispatch.calls = () => calls;
  return dispatch;
};

const TASK = { provider: "glm", connection: { id: "c1" }, model: "m" };

describe("rampLevels", () => {
  it("doubles 1→32 and truncates at maxLevel", () => {
    expect(rampLevels()).toEqual([1, 2, 4, 8, 16, 32]);
    expect(rampLevels(8)).toEqual([1, 2, 4, 8]);
    expect(rampLevels(5)).toEqual([1, 2, 4]);
  });
});

describe("probeConnectionModel", () => {
  it("true limit 5: ramp fails at 8, two refine steps confirm 5, peak never exceeds 8", async () => {
    const dispatch = fakeUpstream({ limit: 5 });
    const result = await probeConnectionModel({ ...TASK, dispatch });
    expect(result).toEqual({ status: "ok", budget: 5, requests: 26 });
    expect(dispatch.peak()).toBeLessThanOrEqual(8);
    expect(dispatch.peak()).toBeGreaterThanOrEqual(5); // it really reached 5
    // audit trail: 1+2+4+8 ramp + 6 (fail) + 5 (ok) refine = 26 upstream calls
    expect(result.requests).toBe(26);
  });

  it("a key refused at level 1 classifies instead of reporting a budget (throttle)", async () => {
    const dispatch = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: 429, bodyText: "rate limit exceeded" }) });
    const result = await probeConnectionModel({ ...TASK, dispatch });
    expect(result.status).toBe("throttle");
    expect(result.reason).toContain("rate limit");
    expect(result.budget).toBeUndefined();
  });

  it("level-1 auth refusal reports status auth", async () => {
    const dispatch = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: 401, bodyText: "token expired" }) });
    expect((await probeConnectionModel({ ...TASK, dispatch })).status).toBe("auth");
  });

  // Found live 2026-11-16: the scan's default probeFn calls this WITHOUT a
  // dispatch, and with none the dispatch call threw TypeError — every level
  // rejected, the pair read `unreachable` with probeRequests 0. The default
  // must resolve the registry transport + global fetch itself.
  it("without an explicit dispatch it probes via the registry + global fetch (the scan's default path)", async () => {
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url, auth: init?.headers?.Authorization });
      return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });
    };
    try {
      const connection = { id: "c-live", apiKey: "sk-probe" };
      const result = await probeConnectionModel({ provider: "glm", connection, model: "glm-5.3-flash" });
      expect(result).toEqual({ status: "ok", budget: 32, requests: 63, unbounded: true });
      expect(calls.length).toBe(63);
      expect(calls[0].url).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
      expect(calls[0].auth).toMatch(/^Bearer /);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("level-1 z.ai 1113 reports balance, 1211 reports config", async () => {
    const balance = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: 429, bodyText: '{"code":"1113"}' }) });
    expect((await probeConnectionModel({ ...TASK, dispatch: balance })).status).toBe("balance");
    const config = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: 400, bodyText: '{"code":"1211"}' }) });
    expect((await probeConnectionModel({ ...TASK, dispatch: config })).status).toBe("config");
  });

  it("a level-1 quota refusal reports status quota, carrying no budget", async () => {
    // Live 2026-11-16: deepseek-v4.1-flash on opencode-go is spent for the
    // month; the probe must say "quota" (a measured ZERO), not throttle.
    const dispatch = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: 429, bodyText: '{"error":{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly)"}}' }) });
    const result = await probeConnectionModel({ ...TASK, provider: "opencode-go", dispatch });
    expect(result.status).toBe("quota");
    expect(result.budget).toBeUndefined();
  });

  it("fetch-level network failures report unreachable", async () => {
    const dispatch = fakeUpstream({ limit: 0, fail: () => ({ ok: false, status: null, bodyText: "AbortError: The operation was aborted" }) });
    expect((await probeConnectionModel({ ...TASK, dispatch })).status).toBe("unreachable");
  });

  it("an unsupported provider type stops after one call and still counts it (review minor 6)", async () => {
    const dispatch = fakeUpstream({ limit: 0, fail: () => ({ ok: false, unsupported: true }) });
    const result = await probeConnectionModel({ ...TASK, dispatch });
    expect(result).toEqual({ status: "unsupported", reason: "provider type not supported for probing", requests: 1 });
    expect(dispatch.calls()).toBe(1);
  });

  it("a limit above maxLevel caps the budget at maxLevel", async () => {
    const dispatch = fakeUpstream({ limit: 40 });
    const result = await probeConnectionModel({ ...TASK, maxLevel: 32, dispatch });
    expect(result).toEqual({ status: "ok", budget: 32, requests: 63, unbounded: true }); // 1+2+4+8+16+32
    expect(dispatch.peak()).toBeLessThanOrEqual(32);
  });

  it("a ramp that never fails is unbounded: the top level is 'no limit seen', not a measured limit", async () => {
    const result = await probeConnectionModel({ ...TASK, maxLevel: 8, dispatch: fakeUpstream({}) });
    expect(result).toEqual({ status: "ok", budget: 8, requests: 15, unbounded: true });
  });

  it("a measured limit carries no unbounded flag", async () => {
    const result = await probeConnectionModel({ ...TASK, dispatch: fakeUpstream({ limit: 5 }) });
    expect(result.unbounded).toBeUndefined();
  });

  it("a 200 without choices counts as failure (budget 2)", async () => {
    const dispatch = fakeUpstream({
      limit: 2,
      fail: () => ({ ok: false, status: 200, bodyText: '{"error":"no choices"}' }),
    });
    expect(await probeConnectionModel({ ...TASK, dispatch })).toEqual({ status: "ok", budget: 2, requests: 10 }); // 1+2+4 + refine 3
  });

  it("a dispatch that rejects reads as a failed call, not a crash", async () => {
    const dispatch = async () => { throw new Error("socket hangup"); };
    expect((await probeConnectionModel({ ...TASK, dispatch })).status).toBe("unreachable");
  });
});

describe("makeDefaultDispatch", () => {
  const baseConn = { id: "c1", provider: "glm", authType: "apiKey", apiKey: "sk-1", providerSpecificData: {} };

  it("posts the probe body to the openai transport with a Bearer apiKey", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 }));
    const dispatch = makeDefaultDispatch({ fetchImpl });
    const result = await dispatch({ ...TASK, connection: baseConn, model: "glm-5.3-flash" });
    expect(result).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer sk-1");
    const body = JSON.parse(init.body);
    expect(body).toEqual({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 8, stream: false });
    expect(init.signal).toBeDefined();
  });

  it("prefers the connection's own baseUrl and falls back to accessToken", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
    const dispatch = makeDefaultDispatch({ fetchImpl });
    await dispatch({ ...TASK, connection: { id: "c2", provider: "glm", authType: "oauth", accessToken: "tok-9", providerSpecificData: { baseUrl: "https://relay.example/v4/chat/completions" } } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://relay.example/v4/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer tok-9");
  });

  it("a 200 without choices is a failed call carrying status and body", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":"no choices"}', { status: 200 }));
    const result = await makeDefaultDispatch({ fetchImpl })(TASK);
    expect(result).toEqual({ ok: false, status: 200, bodyText: '{"error":"no choices"}' });
  });

  it("a provider with no openai transport is unsupported (never fetched)", async () => {
    const fetchImpl = vi.fn();
    const result = await makeDefaultDispatch({ fetchImpl })({ provider: "nogpt", connection: baseConn, model: "m" });
    expect(result).toEqual({ ok: false, unsupported: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a custom provider node (openai-compatible-*, connection baseUrl) is probeable via its own baseUrl", async () => {
    // Custom nodes are not registry ids: their wire shape IS the generic
    // openai POST at the connection's own baseUrl — the same shape the
    // runtime chat path builds (default executor buildUrl). Without this the
    // probe reports unsupported and the re-check scheduler drops the lane
    // without ever touching the wire.
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), { status: 200 }));
    const dispatch = makeDefaultDispatch({ fetchImpl });
    const result = await dispatch({
      provider: "openai-compatible-chat-1f4a7e22-9000-4a10-b001-fanout000001",
      connection: { id: "c9", provider: "openai-compatible-chat-1f4a7e22-9000-4a10-b001-fanout000001", apiKey: "sk-fnt-a", providerSpecificData: { baseUrl: "http://localhost:9101/v1", apiType: "chat" } },
      model: "stub-quota-model",
    });
    expect(result).toEqual({ ok: true });
    expect(fetchImpl.mock.calls[0][0]).toBe("http://localhost:9101/v1/chat/completions");
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-fnt-a");
  });

  it("an unknown provider id is unsupported", async () => {
    const result = await makeDefaultDispatch({ fetchImpl: vi.fn() })({ provider: "acme", connection: baseConn, model: "m" });
    expect(result).toEqual({ ok: false, unsupported: true });
  });

  it("a fetch throw reads as a network failure", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("connect ECONNREFUSED"); });
    const result = await makeDefaultDispatch({ fetchImpl })(TASK);
    expect(result.status).toBe(null);
    expect(result.ok).toBe(false);
    expect(result.bodyText).toContain("ECONNREFUSED");
  });

  it("passes the dispatcher through to fetch when set", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{}] }), { status: 200 }));
    const dispatcher = { agent: "undici-proxy" };
    await makeDefaultDispatch({ fetchImpl, dispatcher })(TASK);
    expect(fetchImpl.mock.calls[0][1].dispatcher).toBe(dispatcher);
  });
});

// Keyless providers (opencode free) gate on TLS fingerprint + stream-forced
// bodies — the generic openai POST can never reach them. makeExecutorDispatch
// drives the provider's REAL executor (its transformRequest/buildHeaders/
// impersonating fetch) so the probe measures the lane live traffic uses.
const executorState = vi.hoisted(() => ({ calls: [], respond: null }));
vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: (provider) => (provider === "opencode" || provider === "opencode-go" || provider === "commandcode" ? {
    execute: async ({ model, body, stream, credentials, signal }) => {
      executorState.calls.push({ model, stream, body, hasBody: !!body, hasSignal: !!signal, bareCreds: !credentials || Object.keys(credentials).length === 0, apiKey: credentials?.apiKey });
      const respond = executorState.respond;
      if (respond) return respond();
      const streamBody = { getReader: () => ({ read: async () => ({ done: true }) }) };
      return { response: { ok: true, status: 200, body: streamBody } };
    },
  } : null),
  hasSpecializedExecutor: (provider) => provider === "opencode" || provider === "opencode-go" || provider === "commandcode",
}));

describe("makeExecutorDispatch", () => {
  beforeEach(() => { executorState.respond = null; });

  it("runs one streamed completion through the provider's real executor", async () => {
    const { makeExecutorDispatch } = await import("../../src/lib/fork/capacity/probe.js");
    const dispatch = makeExecutorDispatch();
    const result = await dispatch({ provider: "opencode", connection: { id: "opencode" }, model: "mimo-v2.6-flash-free" });
    expect(result).toEqual({ ok: true });
    expect(executorState.calls[0].model).toBe("mimo-v2.6-flash-free");
    expect(executorState.calls[0].stream).toBe(true); // free lane rejects non-streaming
    expect(executorState.calls[0].hasBody).toBe(true);
    expect(executorState.calls[0].hasSignal).toBe(true);
    expect(executorState.calls[0].bareCreds).toBe(true); // keyless — no credentials to pass
  });

  it("surfaces executor-level failures as classified dispatch results", async () => {
    const { makeExecutorDispatch } = await import("../../src/lib/fork/capacity/probe.js");
    executorState.respond = () => ({
      response: { ok: false, status: 429, body: { getReader: () => ({ read: async () => ({ done: true }) }) }, text: async () => '{"type":"error","error":{"type":"FreeUsageLimitError"}}' },
    });
    const result = await makeExecutorDispatch()({ provider: "opencode", connection: { id: "opencode" }, model: "m" });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(429);
    expect(result.bodyText).toContain("FreeUsageLimitError");
  });

  it("a provider without an executor is unsupported for executor probing", async () => {
    const { makeExecutorDispatch } = await import("../../src/lib/fork/capacity/probe.js");
    const result = await makeExecutorDispatch()({ provider: "unknown-prov", connection: { id: "x" }, model: "m" });
    expect(result).toEqual({ ok: false, unsupported: true });
  });

  it("dispatchFor picks the executor for executor-only providers and the transport path otherwise", async () => {
    const { dispatchFor } = await import("../../src/lib/fork/capacity/probe.js");
    const viaExecutor = await dispatchFor("opencode")({ provider: "opencode", connection: { id: "opencode" }, model: "m" });
    expect(viaExecutor).toEqual({ ok: true });
    const nogpt = await dispatchFor("nogpt")({ provider: "nogpt", connection: {}, model: "m" });
    // nogpt has no openai transport and no executor → generic dispatch → unsupported
    expect(nogpt.unsupported).toBe(true);
    const glm = dispatchFor("glm");
    // glm declares an openai transport → the default fetch-based dispatch (not executor)
    expect(await glm({ provider: "glm", connection: { apiKey: "k" }, model: "m" })).toBeDefined();
  });

  // Found live 2026-11-16: opencode-go declares an openai transport, so
  // dispatchFor took the generic fetch path — which sends no
  // x-opencode-session, and upstream answered 400 MissingSessionID for every
  // probe. A provider with a specialized executor must be probed through it,
  // and the executor must receive the connection's credentials (the probe
  // otherwise runs keyless and gets 401).
  it("a provider with a specialized executor is probed through it, with the connection's credentials", async () => {
    const { dispatchFor } = await import("../../src/lib/fork/capacity/probe.js");
    executorState.calls.length = 0;
    const result = await dispatchFor("opencode-go")({
      provider: "opencode-go",
      connection: { id: "c-ocg", apiKey: "sk-ocg" },
      model: "beam-free",
    });
    expect(result).toEqual({ ok: true });
    expect(executorState.calls.length).toBe(1);
    expect(executorState.calls[0].apiKey).toBe("sk-ocg");
  });

  // Found live 2026-12-31 on prod: the commandcode probe sent the bare OpenAI
  // body to CommandCodeExecutor, which expects the translated {threadId,
  // config, params:{messages:[{content:[blocks]}]}} shape. Upstream answered
  // 400 BAD_REQUEST and the scan recorded reason "throttle", never a budget.
  it("translates the probe body into the provider format before calling the executor (commandcode)", async () => {
    const { makeExecutorDispatch } = await import("../../src/lib/fork/capacity/probe.js");
    executorState.calls.length = 0;
    const result = await makeExecutorDispatch()({
      provider: "commandcode",
      connection: { id: "c-cmc", apiKey: "user_test" },
      model: "deepseek/deepseek-v4.1-flash",
    });
    expect(result).toEqual({ ok: true });
    const { body, apiKey } = executorState.calls[0];
    expect(apiKey).toBe("user_test");
    expect(body.params).toBeDefined();
    expect(body.params.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(body.params.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
    expect(body.config).toBeDefined();
    expect(body.threadId).toBeTruthy();
    expect(body.messages).toBeUndefined();
  });
});
