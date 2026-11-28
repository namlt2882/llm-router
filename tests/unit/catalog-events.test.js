import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ add: vi.fn() }));
const mod = await import("../../src/lib/catalogEvents.js");

beforeEach(() => {
  vi.unstubAllEnvs();
  mocks.add.mockReset();
  mocks.add.mockResolvedValue({ id: "job-1" });
  mod.__resetCatalogEventsForTests({ add: mocks.add });
});

describe("catalogEvents", () => {
  it("is a no-op without REDIS_URL", async () => {
    vi.stubEnv("REDIS_URL", "");
    mod.__resetCatalogEventsForTests({});
    expect(() => mod.scheduleCatalogChange("test")).not.toThrow();
    await mod.__drainForTests();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it("adds one job for a burst inside the debounce window", async () => {
    mod.scheduleCatalogChange("a");
    mod.scheduleCatalogChange("b");
    mod.scheduleCatalogChange("c");

    await mod.__drainForTests();

    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.add.mock.calls[0][0]).toBe("catalog-changed");
    expect(mocks.add.mock.calls[0][1]).toEqual({ reason: "c", at: expect.any(Number) });
  });

  it("swallows a rejected add", async () => {
    mocks.add.mockRejectedValueOnce(new Error("redis down"));
    mod.scheduleCatalogChange("a");

    await expect(mod.__drainForTests()).resolves.toBeUndefined();
  });

  it("drops an empty reason rather than publishing it", async () => {
    mod.scheduleCatalogChange("");

    await mod.__drainForTests();

    expect(mocks.add.mock.calls[0][1].reason).toBe("changed");
  });
});
