import { complete } from "../llmClient.js";
import { reviewerLanguageInstruction } from "../languages.js";

const SYSTEM = `[[REVIEWER]] You are the reviewer agent in a multi-agent research pipeline.
Check the draft report against the original topic/question. Be strict: if the draft
does not actually answer the question, ignores the plan, or contradicts the research
findings, ask for a revision. Reply in exactly this format and nothing else:
STATUS: approved
REASON: <one short sentence>

or

STATUS: needs_revision
REASON: <one short sentence naming the specific problem to fix>`;

/**
 * @returns {Promise<{status: "approved"|"needs_revision", reason: string, raw: string, parsed: boolean, usage: object}>}
 */
export async function reviewReport({ topic, report, language, onDelta, onRetry, signal }) {
  const { text, usage } = await complete({
    // The STATUS keywords stay English even in translated runs - they are parsed.
    system: SYSTEM + reviewerLanguageInstruction(language),
    prompt: `Topic: ${topic}\n\nDraft report:\n${report}\n\nEvaluate it.`,
    maxTokens: 300,
    onDelta,
    onRetry,
    signal,
  });

  const statusMatch = /STATUS:\s*(approved|needs[_\s-]?revision)/i.exec(text);
  const reasonMatch = /REASON:\s*(.+)/i.exec(text);

  let status;
  let parsed = true;

  if (statusMatch) {
    status = /needs/i.test(statusMatch[1]) ? "needs_revision" : "approved";
  } else {
    // The model broke format. Rather than silently approving, look for negative
    // signals in the free text and fall back to approval only if none are found.
    parsed = false;
    status = /\b(revise|revision|reject|insufficient|does not|doesn't|missing|fails?)\b/i.test(text)
      ? "needs_revision"
      : "approved";
  }

  return {
    status,
    reason: reasonMatch?.[1]?.trim() ?? (parsed ? "" : "Reviewer response could not be parsed."),
    raw: text,
    parsed,
    usage,
  };
}
