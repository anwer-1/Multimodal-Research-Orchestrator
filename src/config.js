const apiKey = (process.env.GEMINI_API_KEY || "").trim();

export const config = {
  apiKey,
  model: (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),

  // No key -> run fully offline against deterministic mock responses.
  mock: apiKey.length === 0,

  // Per-call network budget. Streaming keeps connections open longer than a
  // plain request, so this is generous rather than tight.
  timeoutMs: intFromEnv("REQUEST_TIMEOUT_MS", 60_000),

  // Retries apply per agent call, not per pipeline run.
  retries: intFromEnv("LLM_RETRIES", 3),

  // Guardrails on user input, enforced before anything reaches the model.
  limits: {
    topicChars: intFromEnv("MAX_TOPIC_CHARS", 2_000),
    referenceChars: intFromEnv("MAX_REFERENCE_CHARS", 20_000),
    imageBytes: intFromEnv("MAX_IMAGE_BYTES", 8 * 1024 * 1024),
  },

  // How many finished runs to keep on disk for the history panel.
  historyLimit: intFromEnv("HISTORY_LIMIT", 25),
};

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Redacts the key for logs/UI: we surface *that* a key is configured and a few
 * trailing characters so the user can tell which key is loaded, never the key.
 */
export function keyFingerprint() {
  if (!apiKey) return null;
  return `…${apiKey.slice(-4)}`;
}
