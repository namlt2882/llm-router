// The cost stamped on the stream (wavebot_cost_credits), the cost recorded on the
// usage row (budgetUsageFields -> usagehistory.costcredits) and the cost the hold
// reaper reads back (/api/fork/hold/:id) must all be the same number, computed from
// the provider's raw usage — never from the client-facing buffer or a request estimate.
import { describe, expect, it } from "vitest";
import { createSSEStream, createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createBudgetStream, actualCostCredits, budgetUsageFields } from "../../open-sse/utils/budget.js";
import { estimateInputTokens, estimateOutputTokens } from "../../open-sse/utils/usageTracking.js";

const SALE = { input: 5332.56, output: 15997.68, cached: 373.2792, reasoning: 15997.68, cacheCreation: 4443.808888, perImage: 0 };
const enc = new TextEncoder();
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;

async function readAll(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += dec.decode(value, { stream: true });
  }
}

function dataEvents(text) {
  return text.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)));
}

// One stream through stream.js (client-facing) then budget.js (cost stamp), the live order.
async function run(lines, { body, sale = SALE, holdId = "hold-x", format = "openai" } = {}) {
  let finalUsage = null;
  const sseStream = createSSEStream({
    mode: "passthrough",
    provider: "opencode-go",
    body,
    onStreamComplete: (_content, usage) => { finalUsage = usage; },
  });
  const ctx = { credits: 1_000_000, holdId, sale, inputTokens: 0, spent: 0, format };
  const writer = sseStream.writable.getWriter();
  const readPromise = readAll(sseStream.readable.pipeThrough(createBudgetStream(ctx)));
  for (const l of lines) await writer.write(enc.encode(l));
  await writer.close();
  const out = await readPromise;
  return { out, finalUsage, ctx, events: dataEvents(out) };
}

const BODY = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hello ".repeat(800) }] };

describe("stream billing basis (provider raw usage)", () => {
  it("opencode-go's trailing choices:[] usage chunk is billed at the provider's tokens, not the injected estimate", async () => {
    const providerUsage = {
      prompt_tokens: 6031,
      completion_tokens: 8,
      total_tokens: 6039,
      prompt_tokens_details: { cached_tokens: 5888 },
      completion_tokens_details: { reasoning_tokens: 8 },
    };
    const lines = [
      sse({ id: "c", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
      // finish chunk carries no usage: stream.js fills in the request estimate
      sse({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "length" }] }),
      // provider reports the real usage in a separate trailing chunk (observed live)
      sse({ choices: [], usage: providerUsage }),
      "data: [DONE]\n\n",
    ];

    const { finalUsage, ctx, events } = await run(lines, { body: BODY });

    // usage saved to usagehistory must be the provider's raw tokens, not the estimate
    expect(finalUsage.prompt_tokens).toBe(6031);
    expect(finalUsage.cached_tokens).toBe(5888);
    expect(finalUsage.completion_tokens).toBe(8);

    // the charge is the raw provider cost: 143 uncached + 5888 cached + 8 reasoning
    const expected = 4;
    expect(actualCostCredits({ prompt_tokens: 6031, completion_tokens: 8, cached_tokens: 5888, reasoning_tokens: 8 }, SALE)).toBe(expected);
    expect(ctx.spent).toBe(expected);

    // the same number is what usagehistory records for the same tokens, and what the
    // stamped events carry — no 2000-token buffer subtracted on top of raw usage
    const row = budgetUsageFields(finalUsage, { holdId: "hold-x", sale: SALE, saved: false });
    expect(row.costCredits).toBe(String(expected));

    const stamped = events.filter((e) => e.wavebot_cost_credits !== undefined);
    expect(stamped.length).toBeGreaterThan(0);
    for (const e of stamped) expect(e.wavebot_cost_credits).toBe(expected);

    // client-facing usage still carries the router's +2000 buffer on every event
    const trailing = events[events.length - 1];
    expect(trailing.usage.prompt_tokens).toBe(6031 + 2000);
    expect(trailing.usage.total_tokens).toBe(6039 + 2000);
  });

  it("with no provider usage the estimate is billed and recorded on the same unbuffered basis", async () => {
    const lines = [
      sse({ id: "c", choices: [{ index: 0, delta: { content: "y".repeat(400) }, finish_reason: null }] }),
      sse({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ];

    const { finalUsage, ctx } = await run(lines, { body: BODY });

    const estIn = estimateInputTokens(BODY);
    const estOut = estimateOutputTokens(400);
    expect(finalUsage.prompt_tokens).toBe(estIn);
    expect(finalUsage.completion_tokens).toBe(estOut);

    const expected = actualCostCredits({ prompt_tokens: estIn, completion_tokens: estOut }, SALE);
    expect(ctx.spent).toBe(expected);
    const row = budgetUsageFields(finalUsage, { holdId: "hold-x", sale: SALE, saved: false });
    expect(row.costCredits).toBe(String(expected));
  });

  it("translated streams (ollama NDJSON → openai) bill the raw provider tokens too, not raw minus a phantom buffer", async () => {
    const enc = new TextEncoder();
    const lines = [
      JSON.stringify({ model: "gpt-oss:120b", message: { role: "assistant", content: "hi" }, done: false }),
      JSON.stringify({ model: "gpt-5", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 11, eval_count: 7 }),
    ].join("\n") + "\n";
    let finalUsage = null;
    const sseStream = createSSETransformStreamWithLogger(
      FORMATS.OLLAMA, FORMATS.OPENAI, "ollama", null, null, "gpt-oss:120b",
      null, null, (_c, u) => { finalUsage = u; },
    );
    const ctx = { credits: 1_000_000, holdId: "hold-x", sale: SALE, inputTokens: 0, spent: 0, format: "openai" };
    const writer = sseStream.writable.getWriter();
    const readPromise = readAll(sseStream.readable.pipeThrough(createBudgetStream(ctx)));
    await writer.write(enc.encode(lines));
    await writer.close();
    await readPromise;

    expect(finalUsage.prompt_tokens).toBe(11);
    expect(finalUsage.completion_tokens).toBe(7);
    const expected = actualCostCredits({ prompt_tokens: 11, completion_tokens: 7 }, SALE);
    expect(ctx.spent).toBe(expected);
    const row = budgetUsageFields(finalUsage, { holdId: "hold-x", sale: SALE, saved: false });
    expect(row.costCredits).toBe(String(expected));
  });
});
