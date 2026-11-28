// The normalized, versioned catalog WaveBot mirrors.
//
// `GET /v1/models` is shaped for OpenAI clients, not for a consumer that must
// decide what it may safely delete: it is per-kind, it filters disabled models
// out entirely, it invents `{alias}/search` ids that `handleSearch` cannot
// resolve, and it silently returns partial data when a source read fails.
// This module builds one payload for every kind on top of the same
// `buildModelsList` and adds the two signals WaveBot needs: `completeKinds`
// (did this kind build without a swallowed error?) and `configuredIds` (does
// the router still have this id at all, even if it cannot serve it now?).
//
// Deleted vs temporarily unreachable is the whole point. A provider whose
// connection is paused keeps every one of its ids in `configuredIds` — WaveBot
// hides them but must never prune configuration that a maintenance pause only
// made temporarily unusable.

import crypto from "node:crypto";

import { AI_PROVIDERS, FREE_PROVIDERS } from "@/shared/constants/providers";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS } from "@/shared/constants/models";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { buildModelsList } from "@/app/api/v1/models/route.js";

export const CATALOG_KINDS = ["llm", "image", "imageToText", "webSearch"];

// One build per kind group. `imageToText` is a separate call because
// buildModelsList treats it as a service kind, not a synonym for llm — and an
// imageToText custom model is ALSO returned by the llm call, which is why the
// merge below unions kinds instead of overwriting.
export const CATALOG_GROUPS = [
  { kind: "llm", filter: ["llm"] },
  { kind: "image", filter: ["image"] },
  { kind: "imageToText", filter: ["imageToText"] },
  { kind: "webSearch", filter: ["webSearch", "webFetch"] },
];

const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])),
  ...Object.fromEntries(Object.values(AI_PROVIDERS).map((p) => [p.alias, p.id])),
};

function upstreamOf(id, ownedBy) {
  if (!ownedBy || ownedBy === "combo") return null;
  const providerId = ALIAS_TO_PROVIDER_ID[ownedBy] || ownedBy;
  const slash = id.indexOf("/");
  const modelId = slash > 0 ? id.slice(slash + 1) : id;
  return `${providerId}/${modelId}`;
}

function windowOf(raw) {
  const n = Number.isFinite(raw.context_length) ? raw.context_length : Number(raw?.capabilities?.contextWindow);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function maxOutputOf(raw) {
  const n = Number.isFinite(raw.max_completion_tokens) ? raw.max_completion_tokens : Number(raw?.capabilities?.maxOutput);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function entryFromModel(raw, kind) {
  return {
    id: raw.id,
    kind,
    kinds: [kind],
    source: raw.owned_by === "combo" ? "combo" : "model",
    available: true,
    reason: null,
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
    ownedBy: raw.owned_by ?? null,
    upstreamModel: upstreamOf(raw.id, raw.owned_by),
    capabilities: raw.capabilities ?? {},
    contextWindow: windowOf(raw),
    maxOutput: maxOutputOf(raw),
  };
}

function kindOfStaticModel(alias, modelId) {
  const declared = (PROVIDER_MODELS[alias] || []).find((m) => m.id === modelId)?.kind;
  return declared || "llm";
}

async function readConfig() {
  const [connections, combos, customModels, aliases, disabled] = await Promise.all([
    getProviderConnections(),
    getCombos(),
    getCustomModels(),
    getModelAliases(),
    getDisabledModels(),
  ]);
  return {
    connections: (connections || []).filter((c) => c.isActive !== false),
    combos: combos || [],
    customModels: customModels || [],
    aliases: aliases || {},
    disabled: disabled || {},
  };
}

export async function buildCatalogPayload() {
  const completeKinds = new Set();
  const byId = new Map();
  const errorsByKind = new Map();

  // Search combos are the one thing the web group is trusted for; its
  // synthetic `{alias}/search` / `{alias}/fetch` ids are dropped because
  // handleSearch resolves a provider, not those ids.
  for (const group of CATALOG_GROUPS) {
    const errors = [];
    let list = [];
    try {
      list = await buildModelsList(group.filter, { errors });
    } catch (error) {
      errors.push({ source: group.kind, error });
      list = [];
    }
    errorsByKind.set(group.kind, errors);

    for (const raw of list) {
      if (!raw?.id) continue;
      if (group.kind === "webSearch") {
        if (raw.owned_by !== "combo") continue;
        // Both search and fetch combos are served by handleSearch, and the
        // catalog contract has no webFetch kind (CATALOG_KINDS is the complete
        // set, so completeKinds could never cover one): tagging a fetch combo
        // webFetch would make its row unprunable in the mirror forever.
        const kind = "webSearch";
        const existing = byId.get(raw.id);
        if (existing) {
          if (!existing.kinds.includes(kind)) existing.kinds.push(kind);
          continue;
        }
        byId.set(raw.id, entryFromModel(raw, kind));
        continue;
      }
      const existing = byId.get(raw.id);
      if (existing) {
        if (!existing.kinds.includes(group.kind)) existing.kinds.push(group.kind);
        continue;
      }
      byId.set(raw.id, entryFromModel(raw, group.kind));
    }
  }

  let config;
  try {
    config = await readConfig();
  } catch (error) {
    // Without the configuration reads we cannot tell deleted from paused, so
    // no kind is complete. The usable entries built above are still returned.
    for (const kind of CATALOG_KINDS) {
      if (!errorsByKind.has(kind)) errorsByKind.set(kind, []);
      errorsByKind.get(kind).push({ source: "configuration", error });
    }
    config = { connections: [], combos: [], customModels: [], aliases: {}, disabled: {} };
  }

  for (const kind of CATALOG_KINDS) {
    if ((errorsByKind.get(kind) || []).length === 0) completeKinds.add(kind);
  }

  // Search engines: the provider alias is what `handleSearch` accepts, so that
  // is the id WaveBot stores. Only providers that can actually serve one are
  // emitted; the rest stay in configuredIds below.
  const activeProviders = new Set(config.connections.map((c) => c.provider));
  for (const [providerId, provider] of Object.entries(AI_PROVIDERS)) {
    if (!provider?.searchConfig && !provider?.searchViaChat) continue;
    if (!activeProviders.has(providerId) && !FREE_PROVIDERS[providerId]?.noAuth) continue;
    const alias = provider.alias || providerId;
    byId.set(alias, {
      id: alias,
      kind: "webSearch",
      kinds: ["webSearch"],
      source: "search",
      available: true,
      reason: null,
      name: alias,
      ownedBy: alias,
      upstreamModel: null,
      capabilities: {},
      contextWindow: null,
      maxOutput: null,
    });
  }

  const disabledIds = [];
  for (const [alias, ids] of Object.entries(config.disabled)) {
    if (!Array.isArray(ids)) continue;
    for (const modelId of ids) {
      const id = `${alias}/${modelId}`;
      disabledIds.push(id);
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        kind: kindOfStaticModel(alias, modelId),
        kinds: [],
        source: "model",
        available: false,
        reason: "disabled",
        name: id,
        ownedBy: alias,
        upstreamModel: upstreamOf(id, alias),
        capabilities: {},
        contextWindow: null,
        maxOutput: null,
      });
    }
  }

  const configured = new Set(byId.keys());
  for (const combo of config.combos) {
    if (typeof combo?.name === "string") configured.add(combo.name);
  }
  for (const model of config.customModels) {
    if (model?.providerAlias && model?.id) configured.add(`${model.providerAlias}/${model.id}`);
  }
  for (const [alias, models] of Object.entries(PROVIDER_MODELS)) {
    for (const model of models || []) {
      if (model?.id) configured.add(`${alias}/${model.id}`);
    }
  }
  for (const value of Object.values(config.aliases)) {
    if (typeof value === "string" && value.includes("/")) configured.add(value);
  }
  // A bare search alias is its own id, so `entries` was the only place it could
  // come from — and entries only carries ACTIVE connections. Add every
  // search-capable provider from config, so pausing one hides it instead of
  // making the mirror read the pause as a deletion.
  for (const [providerId, provider] of Object.entries(AI_PROVIDERS)) {
    if (!provider?.searchConfig && !provider?.searchViaChat) continue;
    configured.add(provider.alias || providerId);
  }

  const entries = [...byId.values()].map((e) => ({ ...e, kinds: e.kinds.length ? e.kinds : [e.kind] }));
  const configuredIds = [...configured].sort();
  const sortedDisabled = [...new Set(disabledIds)].sort();
  const version = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        entries: [...entries].sort((a, b) => a.id.localeCompare(b.id)),
        configuredIds,
        disabledIds: sortedDisabled,
      }),
    )
    .digest("hex");

  return {
    version,
    generatedAt: new Date().toISOString(),
    completeKinds: CATALOG_KINDS.filter((k) => completeKinds.has(k)),
    kinds: [...CATALOG_KINDS],
    entries,
    configuredIds,
    disabledIds: sortedDisabled,
  };
}
