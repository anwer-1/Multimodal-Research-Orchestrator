import { config } from "./config.js";
import {
  EmptyResponseError,
  NetworkError,
  CancelledError,
  PipelineError,
  fromGeminiResponse,
} from "./errors.js";
import { withRetry, fetchWithTimeout, sleep, throwIfAborted } from "./retry.js";

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * One text generation call.
 *
 * @param {object} options
 * @param {string} options.system              system instruction (carries the [[TAG]] marker)
 * @param {string} options.prompt
 * @param {number} [options.maxTokens=600]
 * @param {(delta: string) => void} [options.onDelta]  called with each streamed text chunk
 * @param {(info: object) => void} [options.onRetry]   called when a retry is scheduled
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{text: string, usage: {promptTokens: number, outputTokens: number, totalTokens: number}}>}
 */
export async function complete({
  system,
  prompt,
  maxTokens = 600,
  language,
  onDelta,
  onRetry,
  signal,
}) {
  if (config.mock) return mockGenerate({ system, prompt, language, onDelta, signal });
  return generate({ system, parts: [{ text: prompt }], maxTokens, onDelta, onRetry, signal });
}

/** Same as complete(), but prepends a base64 image part (multimodal input). */
export async function completeWithImage({
  system,
  prompt,
  imageBase64,
  mediaType,
  maxTokens = 600,
  language,
  onDelta,
  onRetry,
  signal,
}) {
  if (config.mock || !imageBase64) {
    return mockGenerate({
      system,
      prompt: `${prompt} [image attached: ${imageBase64 ? "yes" : "no"}]`,
      language,
      onDelta,
      signal,
    });
  }

  return generate({
    system,
    parts: [
      { inline_data: { mime_type: mediaType, data: imageBase64 } },
      { text: prompt },
    ],
    maxTokens,
    onDelta,
    onRetry,
    signal,
  });
}

// ---------------------------------------------------------------------------
// Live Gemini calls
// ---------------------------------------------------------------------------

async function generate({ system, parts, maxTokens, onDelta, onRetry, signal }) {
  return withRetry(
    () => streamOnce({ system, parts, maxTokens, onDelta, signal }),
    { retries: config.retries, signal, onRetry }
  );
}

/**
 * A single streaming attempt. Uses Gemini's SSE endpoint so text arrives
 * incrementally - the UI renders it as it lands instead of waiting for the
 * whole agent to finish.
 *
 * Deltas are only emitted once this attempt has produced text. A retry that
 * fires mid-stream would otherwise duplicate what the UI already showed, so
 * the caller is told to reset via the `restart` marker below.
 */
async function streamOnce({ system, parts, maxTokens, onDelta, signal }) {
  const url =
    `${BASE_URL}/${encodeURIComponent(config.model)}:streamGenerateContent` +
    `?alt=sse&key=${encodeURIComponent(config.apiKey)}`;

  const body = {
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      maxOutputTokens: maxTokens,
      temperature: 0.7,
      // Gemini 2.5+ spends "thinking" tokens out of the same output budget, which
      // silently truncated agent replies mid-sentence. These agents do short,
      // well-specified tasks and gain nothing from extended reasoning, so it is
      // switched off - the full budget goes to the visible answer.
      ...(supportsThinking(config.model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  };

  let res;
  try {
    res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { timeoutMs: config.timeoutMs, signal }
    );
  } catch (err) {
    if (err instanceof PipelineError) throw err;
    throw new NetworkError(err.message);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw fromGeminiResponse(res.status, text, config.model);
  }

  let full = "";
  let usage = { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
  let finishReason = null;
  let emittedAny = false;

  for await (const payload of readSSE(res, signal)) {
    throwIfAborted(signal);

    const candidate = payload.candidates?.[0];
    const chunk = (candidate?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("");

    if (chunk) {
      // First delta of a retried attempt: tell the consumer to discard whatever
      // a previous failed attempt already painted.
      if (!emittedAny) onDelta?.("", { restart: true });
      emittedAny = true;
      full += chunk;
      onDelta?.(chunk);
    }

    if (candidate?.finishReason) finishReason = candidate.finishReason;
    if (payload.usageMetadata) {
      usage = {
        promptTokens: payload.usageMetadata.promptTokenCount ?? 0,
        outputTokens: payload.usageMetadata.candidatesTokenCount ?? 0,
        totalTokens: payload.usageMetadata.totalTokenCount ?? 0,
      };
    }
  }

  const text = full.trim();
  if (!text) {
    // SAFETY / RECITATION / PROHIBITED_CONTENT all land here.
    throw new EmptyResponseError(finishReason);
  }

  return { text, usage, finishReason };
}

/** Only 2.5-and-newer Gemini models accept thinkingConfig; older ones 400 on it. */
function supportsThinking(model) {
  const match = /^gemini-(\d+)(?:\.(\d+))?/.exec(model);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  return major > 2 || (major === 2 && minor >= 5);
}

/**
 * Parses an SSE response body into JSON payloads.
 * Gemini sends `data: {json}` records separated by blank lines.
 */
async function* readSSE(res, signal) {
  if (!res.body) throw new NetworkError("The API returned an empty response body.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Records are separated by a blank line; keep the trailing partial.
      const records = buffer.split(/\r?\n\r?\n/);
      buffer = records.pop() ?? "";

      for (const record of records) {
        const json = extractData(record);
        if (json) yield json;
      }
    }

    const tail = extractData(buffer);
    if (tail) yield tail;
  } catch (err) {
    if (signal?.aborted) throw new CancelledError();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock?.();
  }
}

/** Pulls the JSON out of one `data:` SSE record, tolerating multi-line values. */
function extractData(record) {
  const lines = record.split(/\r?\n/).filter((l) => l.startsWith("data:"));
  if (lines.length === 0) return null;

  const raw = lines.map((l) => l.slice(5).trim()).join("");
  if (!raw || raw === "[DONE]") return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null; // partial/keepalive record - safe to skip
  }
}

/**
 * Lists models this key can actually call. Used by the /api/models endpoint and
 * to build a helpful message when the configured model has been retired.
 */
export async function listModels({ signal } = {}) {
  if (config.mock) return [];

  const url = `${BASE_URL}?key=${encodeURIComponent(config.apiKey)}&pageSize=200`;
  const res = await fetchWithTimeout(url, { method: "GET" }, { timeoutMs: 15_000, signal });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw fromGeminiResponse(res.status, text, config.model);
  }

  const data = await res.json();
  return (data.models ?? [])
    .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""));
}

// ---------------------------------------------------------------------------
// Offline mock mode
// ---------------------------------------------------------------------------

/**
 * Deterministic offline responses. Each agent's system prompt embeds a [[TAG]]
 * marker so the mock can answer in-character without a network call.
 *
 * The mock streams word by word on purpose: the UI's live-typing animation then
 * behaves identically with and without an API key, which keeps demos honest.
 */
async function mockGenerate({ system, prompt, onDelta, signal }) {
  const tag = /\[\[(\w+)\]\]/.exec(system || "")?.[1] ?? "GENERIC";
  const text = MOCK_RESPONSES[tag]?.(prompt) ?? "[mock] no response configured for this agent.";

  if (onDelta) {
    onDelta("", { restart: true });
    for (const token of text.match(/\S+\s*/g) ?? [text]) {
      throwIfAborted(signal);
      await sleep(18, signal);
      onDelta(token);
    }
  }

  // Rough stand-in so the metrics panel shows plausible numbers offline.
  const outputTokens = Math.ceil(text.length / 4);
  const promptTokens = Math.ceil((system.length + prompt.length) / 4);

  return {
    text,
    usage: { promptTokens, outputTokens, totalTokens: promptTokens + outputTokens },
    finishReason: "STOP",
  };
}

const MOCK_RESPONSES = {
  PLANNER: () =>
    [
      "1. Clarify the exact question and what a good answer must cover.",
      "2. Pull out the key facts and keywords from the supplied material.",
      "3. If an image was supplied, fold its description into the findings.",
      "4. Draft a short report answering the question.",
      "5. Review the draft against the original question before finalizing.",
    ].join("\n"),

  VISION: () =>
    "[mock vision] Image received and decoded. Offline mode cannot run real vision analysis, so this placeholder stands in for the model's description of the image.",

  RESEARCH: (prompt) =>
    `[mock research] Based on the extracted keywords and statistics, the material centers on: ${topicOf(prompt)}.\n` +
    "- The keyword tool ran locally and produced deterministic evidence.\n" +
    "- No external data source was queried in offline mode.",

  WRITER: (prompt) =>
    `Summary Report\n\n${topicOf(prompt)} is addressed below using the plan and findings gathered by the other agents.\n\n` +
    "Key points:\n" +
    "- Findings from the research step were incorporated directly.\n" +
    "- Any supplied image description was folded in where relevant.\n" +
    "- The structure follows the planner's numbered steps.\n\n" +
    "(Generated in offline mock mode - no live model call was made.)",

  REVIEWER: () =>
    "STATUS: approved\nREASON: The draft covers the topic and follows the plan closely enough for an offline mock run.",
};

function topicOf(prompt) {
  return /Topic:\s*(.+)/i.exec(prompt)?.[1]?.trim() ?? "the requested topic";
}
