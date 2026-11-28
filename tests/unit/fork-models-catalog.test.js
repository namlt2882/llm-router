import { beforeEach, describe, expect, it, vi } from "vitest";

import { PROVIDER_MODELS } from "../../open-sse/config/providerModels.js";

const mocks = vi.hoisted(() => ({
  connections: vi.fn(),
  combos: vi.fn(),
  custom: vi.fn(),
  aliases: vi.fn(),
  disabled: vi.fn(),
  build: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.connections,
  getCombos: mocks.combos,
  getCustomModels: mocks.custom,
  getModelAliases: mocks.aliases,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.disabled }));
vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: mocks.build }));

const { buildCatalogPayload } = await import("../../src/lib/modelCatalog/catalogPayload.js");

const combo = (id, kind) => ({ id, object: "model", owned_by: "combo", ...(kind ? { kind } : {}) });

beforeEach(() => {
  mocks.connections.mockResolvedValue([]);
  mocks.combos.mockResolvedValue([]);
  mocks.custom.mockResolvedValue([]);
  mocks.aliases.mockResolvedValue({});
  mocks.disabled.mockResolvedValue({});
  mocks.build.mockResolvedValue([]);
});

describe("buildCatalogPayload", () => {
  it("tags entries by group and unions kinds for a duplicated id", async () => {
    mocks.build.mockImplementation(async (filter) => {
      if (filter.includes("llm")) {
        return [{ id: "openai/gpt-4o", object: "model", owned_by: "openai", capabilities: { contextWindow: 128000 } }];
      }
      if (filter.includes("imageToText")) {
        return [{ id: "openai/gpt-4o", object: "model", owned_by: "openai" }];
      }
      return [];
    });

    const p = await buildCatalogPayload();
    const e = p.entries.find((x) => x.id === "openai/gpt-4o");
    expect(e.kind).toBe("llm");
    expect(e.kinds).toEqual(["llm", "imageToText"]);
    expect(e.upstreamModel).toBe("openai/gpt-4o");
    expect(e.contextWindow).toBe(128000);
  });

  it("drops synthetic search ids and emits provider aliases instead", async () => {
    mocks.connections.mockResolvedValue([{ provider: "glm", isActive: true }]);
    mocks.build.mockImplementation(async (filter) =>
      filter.includes("webSearch")
        ? [{ id: "glm/search", object: "model", kind: "webSearch", owned_by: "glm" }, combo("web-fast", "webSearch")]
        : [],
    );

    const p = await buildCatalogPayload();
    const ids = p.entries.map((e) => e.id);
    expect(ids).not.toContain("glm/search");
    expect(ids).toContain("web-fast");
    expect(p.entries.find((e) => e.id === "glm")?.source).toBe("search");
  });

  it("mirrors a webFetch combo as a webSearch entry", async () => {
    // The catalog contract has no webFetch kind (CATALOG_KINDS is the complete
    // set), so a row tagged webFetch can never be covered and therefore never
    // pruned — a deleted combo would stay in the mirror forever. handleSearch
    // serves both, so both are webSearch to WaveBot.
    mocks.build.mockImplementation(async (filter) =>
      filter.includes("webSearch") ? [combo("fetch-fast", "webFetch")] : [],
    );

    const p = await buildCatalogPayload();
    const entry = p.entries.find((e) => e.id === "fetch-fast");
    expect(entry.kind).toBe("webSearch");
    expect(entry.kinds).toEqual(["webSearch"]);
  });

  it("lists disabled ids with available:false and reason disabled", async () => {
    mocks.disabled.mockResolvedValue({ glm: ["retired"] });

    const p = await buildCatalogPayload();
    expect(p.entries).toContainEqual(
      expect.objectContaining({ id: "glm/retired", available: false, reason: "disabled" }),
    );
    expect(p.disabledIds).toContain("glm/retired");
  });

  it("keeps a paused provider's ids in configuredIds and out of entries", async () => {
    const first = PROVIDER_MODELS.openai[0];
    const p = await buildCatalogPayload();
    expect(p.entries.map((e) => e.id)).not.toContain(`openai/${first.id}`);
    expect(p.configuredIds).toContain(`openai/${first.id}`);
    expect(p.completeKinds).toContain("llm");
  });

  it("omits a kind from completeKinds when its build reported an error", async () => {
    mocks.build.mockImplementation(async (filter, options) => {
      if (filter.includes("image") && !filter.includes("imageToText")) {
        options.errors.push({ source: "connections", error: new Error("db down") });
      }
      return [];
    });

    const p = await buildCatalogPayload();
    expect(p.completeKinds).not.toContain("image");
    expect(p.kinds).toContain("image");
  });

  it("keeps a paused search provider's alias configured though it is no longer an entry", async () => {
    // A paused connection is hidden from entries, never deleted. For a bare
    // search alias the entry itself is what configuredIds was built from, so
    // without this the pause would look exactly like a deletion to the mirror.
    mocks.connections.mockResolvedValue([]);

    const p = await buildCatalogPayload();
    expect(p.entries.map((e) => e.id)).not.toContain("glm");
    expect(p.configuredIds).toContain("glm");
  });

  it("is stable: same inputs produce the same version", async () => {
    const a = await buildCatalogPayload();
    const b = await buildCatalogPayload();
    expect(a.version).toBe(b.version);
    expect(a.version).toMatch(/^[0-9a-f]{64}$/);
  });
});
