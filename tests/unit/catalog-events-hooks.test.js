import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ schedule: vi.fn() }));

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function dropAdapter() {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
}

async function loadRepos() {
  vi.resetModules();
  vi.doMock("@/lib/catalogEvents", () => ({ scheduleCatalogChange: mocks.schedule }));
  return {
    alias: await import("@/lib/db/repos/aliasRepo.js"),
    combos: await import("@/lib/db/repos/combosRepo.js"),
    disabled: await import("@/lib/db/repos/disabledModelsRepo.js"),
    connections: await import("@/lib/db/repos/connectionsRepo.js"),
    nodes: await import("@/lib/db/repos/nodesRepo.js"),
  };
}

beforeEach(() => {
  dropAdapter();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-catalog-hooks-"));
  process.env.DATA_DIR = tempDir;
  mocks.schedule.mockReset();
});

afterEach(() => {
  dropAdapter();
  vi.doUnmock("@/lib/catalogEvents");
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("catalog-change hooks", () => {
  it("publishes after an alias write, and the write still lands", async () => {
    const { alias } = await loadRepos();
    await alias.setModelAlias("fast", "glm/glm-5.3");
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    expect(await alias.getModelAliases()).toMatchObject({ fast: "glm/glm-5.3" });

    await alias.deleteModelAlias("fast");
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });

  it("publishes after a custom model add and delete", async () => {
    const { alias } = await loadRepos();
    await alias.addCustomModel({ providerAlias: "glm", id: "mine", type: "llm" });
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await alias.deleteCustomModel({ providerAlias: "glm", id: "mine" });
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });

  it("publishes after a combo create, update and delete", async () => {
    const { combos } = await loadRepos();
    const combo = await combos.createCombo({ name: "fast-combo", models: ["glm/glm-5.3"] });
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await combos.updateCombo(combo.id, { models: ["glm/glm-5.3-flash"] });
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
    await combos.deleteCombo(combo.id);
    expect(mocks.schedule).toHaveBeenCalledTimes(3);
  });

  it("publishes after a disable and an enable", async () => {
    const { disabled } = await loadRepos();
    await disabled.disableModels("glm", ["retired"]);
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await disabled.enableModels("glm", ["retired"]);
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });

  it("publishes after a connection create and delete", async () => {
    const { connections } = await loadRepos();
    const conn = await connections.createProviderConnection({
      provider: "glm",
      authType: "apikey",
      name: "hook key",
      apiKey: "k",
    });
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await connections.deleteProviderConnection(conn.id);
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });

  it("publishes after a node create and delete", async () => {
    const { nodes } = await loadRepos();
    const node = await nodes.createProviderNode({
      type: "openai-compatible",
      name: "Hook node",
      prefix: "hook",
      apiType: "openai",
      baseUrl: "https://example.test/v1",
    });
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    await nodes.deleteProviderNode(node.id);
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });
});
