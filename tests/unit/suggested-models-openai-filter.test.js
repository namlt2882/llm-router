import { describe, expect, it } from "vitest";
import { FILTERS } from "../../src/app/api/providers/suggested-models/filters.js";

// Vercel AI Gateway (and six other providers) declare modelsFetcher.type
// "openai"; without this filter /api/providers/suggested-models answers 400 and
// the provider page exposes no models at all.
describe("suggested-models openai filter", () => {
  it("maps OpenAI-style rows with context_window or context_length", () => {
    const rows = FILTERS.openai([
      { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", type: "language", context_window: 128000 },
      { id: "plain-model", context_length: 32000 },
      { id: "bare-model" },
    ]);
    expect(rows).toEqual([
      { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 128000 },
      { id: "plain-model", name: "plain-model", contextLength: 32000 },
      { id: "bare-model", name: "bare-model" },
    ]);
  });

  it("drops Vercel media/utility catalog rows but keeps language and untyped rows", () => {
    const rows = FILTERS.openai([
      { id: "openai/gpt-5", type: "language", name: "GPT-5" },
      { id: "vercel/image-model", type: "image" },
      { id: "vercel/video-model", type: "video" },
      { id: "openai/whisper", type: "transcription" },
      { id: "openai/tts", type: "speech" },
      { id: "openai/text-embedding", type: "embedding" },
      { id: "dahl/chat", name: "Dahl Chat" },
      { notAStringId: true },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["openai/gpt-5", "dahl/chat"]);
  });

  it("tolerates non-array input", () => {
    expect(FILTERS.openai(null)).toEqual([]);
    expect(FILTERS.openai({ id: "x" })).toEqual([]);
  });
});
