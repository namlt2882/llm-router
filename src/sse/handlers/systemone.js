import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings, getCombos, getCustomModels } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { getKeyAccessContext, enforceKeyAccess, enforceKeyAccessResolved } from "../services/keyAccess.js";
import { handleSystemoneCore, validateSystemonePayload } from "open-sse/handlers/systemoneCore.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { handleComboChat, getComboModelsFromData } from "open-sse/services/combo.js";
import { validateSystemoneAnswers } from "open-sse/handlers/systemoneShim.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { releaseAccountSlot, parsePriority } from "../services/accountInflight.js";
import { orderFanoutAttempt } from "../services/fanoutModels.js";
import { fanoutCtxForEntry } from "../services/fanoutBudget.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";

/**
 * Handle System One (Jev) decision requests for the Next.js server.
 * Follows the same auth + account-fallback pattern as handleEmbeddings.
 *
 * @param {Request} request
 */
export async function handleSystemone(request) {
  const startedAt = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("SYSTEMONE", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const url = new URL(request.url);
  const modelStr = body.model;

  log.request("POST", `${url.pathname} | ${modelStr}`);

  // Log API key (masked)
  const apiKey = extractApiKey(request);
  if (apiKey) {
    log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("SYSTEMONE", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }
  if (body.state === undefined || body.state === null) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: state");
  }

  // Combo expansion and the key gate come BEFORE getModelInfo: a combo name has
  // no provider, so the old order (getModelInfo → Invalid model format 400)
  // refused every combo request before any key check could run. Same order as
  // the TTS handler.
  const combos = await getCombos();
  const comboModels = getComboModelsFromData(modelStr, combos);
  const keyAccessDenied = await enforceKeyAccess(await getKeyAccessContext(request), modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  if (comboModels) {
    const comboStrategy = settings.comboStrategies?.[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
    if (!["fallback", "round-robin", "fanout"].includes(comboStrategy)) {
      return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo '${modelStr}': strategy '${comboStrategy}' is not supported for systemone combos`);
    }
    const fanoutCfg = fanoutCtxForEntry(settings.comboStrategies?.[modelStr]);
    // image handler: `resolveSessionIdentity` needs a PLAIN headers object.
    const sessionId = resolveSessionIdentity({ headers: Object.fromEntries(request.headers.entries()), body })?.sessionId || null;
    const priority = parsePriority(request.headers);
    const selection = { fanout: fanoutCfg, sessionId, priority, wait: true };
    const { models: ordered, attemptOrdered } = await orderFanoutAttempt({
      models: comboModels, comboName: modelStr, sessionId, fanoutCtx: fanoutCfg, getModelInfo,
      attempt: (b, m) => handleSingleSystemone(b, m, request, apiKey, settings, selection, { keyAccessChecked: true }),
    });
    return handleComboChat({
      body, models: ordered, handleSingleModel: attemptOrdered, log, comboName: modelStr,
      comboStrategy, comboStickyLimit: settings.comboStickyRoundRobinLimit, sessionId,
      isUsable: (r) => Boolean(r?.answers) && validateSystemoneAnswers(body.questions, r.answers).ok,
    });
  }

  return handleSingleSystemone(body, modelStr, request, apiKey, settings);
}

/**
 * One non-combo member: resolve provider/model, run the credential fallback
 * loop, call the core, record usage. `selection` carries the combo's fanout
 * context so the member credential lookup honours the caller's budgets.
 */
async function handleSingleSystemone(body, modelStr, request, apiKey, settings, selection = null, { keyAccessChecked = false } = {}) {
  const startedAt = Date.now();
  const url = new URL(request.url);

  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    log.warn("SYSTEMONE", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Resolve optional custom-model upstreamModelId (e.g. Cloudflare decision models registered via /api/models/custom).
  let customUpstreamModelId = null;
  try {
    const entry = REGISTRY.find((r) => r.id === provider || r.alias === provider);
    const acceptedAliases = new Set([provider, entry?.id, entry?.alias, entry?.uiAlias, ...(entry?.aliases || [])].filter(Boolean));
    const customModels = await getCustomModels();
    const hit = customModels.find(
      (c) => c && c.type === "systemone" && acceptedAliases.has(c.providerAlias) && c.id === model
        && typeof c.upstreamModelId === "string" && c.upstreamModelId.trim()
    );
    if (hit) customUpstreamModelId = hit.upstreamModelId.trim();
  } catch {
    // DB unreadable: fall back to static registry metadata
  }

  const payloadError = validateSystemonePayload(body, provider, model);
  if (payloadError) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, payloadError);
  }

  // Per-key access control: checked before any credential lookup. Combo
  // members were already checked against the requested combo name above, so
  // they must not be re-checked as standalone member models.
  if (!keyAccessChecked) {
    const keyAccessDenied = await enforceKeyAccessResolved(await getKeyAccessContext(request), modelStr, provider, model);
    if (keyAccessDenied) return keyAccessDenied;
  }

  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Credential + fallback loop (mirrors handleEmbeddings)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, selection || undefined);

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("SYSTEMONE", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.error("AUTH", `No credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      }
      log.warn("SYSTEMONE", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Fork patch #5: the slot came from getProviderCredentials; this handler
    // never streams, so the attempt owns it start to finish.
    let result;
    try {
      result = await handleSystemoneCore({
        body,
        modelInfo: { provider, model, ...(customUpstreamModelId ? { upstreamModelId: customUpstreamModelId } : {}) },
        credentials: refreshedCredentials,
        // Attribution for a shimmed member's chatCore usage row (native members
        // are attributed by the saveRequestUsage below instead).
        connectionId: credentials.connectionId,
        apiKey,
        endpoint: url.pathname,
        log,
        onRequestSuccess: async () => {
          await clearAccountError(credentials.connectionId, credentials, model);
        }
      });
    } finally {
      releaseAccountSlot(credentials.connectionId);
    }

    if (result.success) {
      // `usageRecorded` marks a shimmed member: handleChatCore already metered
      // it — recording again would double-count the call. Native members set no
      // such flag and keep today's path.
      if (result.usage && !result.usageRecorded) {
        saveRequestUsage({
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint: url.pathname,
          tokens: {
            ...result.usage,
            total_tokens: result.usage.prompt_tokens + result.usage.completion_tokens,
          },
          status: "success",
          startedAt,
        }).catch(() => {});
      }
      return result.response;
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}
