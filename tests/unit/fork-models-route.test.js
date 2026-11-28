import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ build: vi.fn(), admin: vi.fn() }));

vi.mock("@/lib/modelCatalog/catalogPayload.js", () => ({ buildCatalogPayload: mocks.build }));
vi.mock("@/lib/forkAdminAuth", () => ({
  // The 401 case must come from the REAL guard, so this mock only answers the
  // authenticated case; the unauthenticated request is routed to it too and it
  // returns false unless a bearer is present.
  assertForkAdmin: mocks.admin,
}));

const { GET, __resetCatalogCacheForTests } = await import("../../src/app/api/fork/models/route.js");

const payload = {
  version: "a".repeat(64),
  generatedAt: "2026-11-28T10:00:00.000Z",
  completeKinds: ["llm"],
  kinds: ["llm", "image", "imageToText", "webSearch"],
  entries: [],
  configuredIds: [],
  disabledIds: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetCatalogCacheForTests();
  mocks.build.mockResolvedValue(payload);
  mocks.admin.mockImplementation(async (request) =>
    (request.headers.get("authorization") || "").startsWith("Bearer "),
  );
});

describe("GET /api/fork/models", () => {
  it("rejects an unauthenticated request", async () => {
    const res = await GET(new Request("http://localhost/api/fork/models"));
    expect(res.status).toBe(401);
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("returns the catalog for an admin bearer", async () => {
    const res = await GET(
      new Request("http://localhost/api/fork/models", { headers: { authorization: "Bearer t" } }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).version).toBe(payload.version);
  });

  it("serves the cached payload without rebuilding", async () => {
    const init = { headers: { authorization: "Bearer t" } };
    await GET(new Request("http://localhost/api/fork/models", init));
    await GET(new Request("http://localhost/api/fork/models", init));
    expect(mocks.build).toHaveBeenCalledTimes(1);
  });

  it("rebuilds when refresh=1 is asked", async () => {
    const init = { headers: { authorization: "Bearer t" } };
    await GET(new Request("http://localhost/api/fork/models", init));
    await GET(new Request("http://localhost/api/fork/models?refresh=1", init));
    expect(mocks.build).toHaveBeenCalledTimes(2);
  });

  it("serves the last good payload with stale:true when a refresh throws", async () => {
    const init = { headers: { authorization: "Bearer t" } };
    await GET(new Request("http://localhost/api/fork/models", init));
    mocks.build.mockRejectedValueOnce(new Error("boom"));
    const res = await GET(new Request("http://localhost/api/fork/models?refresh=1", init));
    expect(res.status).toBe(200);
    expect((await res.json()).stale).toBe(true);
  });

  it("returns 503 when a refresh throws and nothing was cached", async () => {
    mocks.build.mockRejectedValueOnce(new Error("boom"));
    const res = await GET(
      new Request("http://localhost/api/fork/models", { headers: { authorization: "Bearer t" } }),
    );
    expect(res.status).toBe(503);
  });
});
