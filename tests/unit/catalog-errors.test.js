import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => {
    throw new Error("db down");
  }),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

import { buildModelsList } from "../../src/app/api/v1/models/route.js";

describe("buildModelsList error channel", () => {
  it("records a swallowed source failure instead of only logging it", async () => {
    const errors = [];
    await buildModelsList(["llm"], { errors });
    expect(errors.map((e) => e.source)).toContain("connections");
  });

  it("leaves callers that pass no array unchanged", async () => {
    await expect(buildModelsList(["llm"])).resolves.toBeInstanceOf(Array);
  });
});
