import { complete } from "../llmClient.js";
import { languageInstruction } from "../languages.js";
import { extractKeywords, extractPhrases, basicStats } from "../tools/textTools.js";

const SYSTEM = `[[RESEARCH]] You are the research agent in a multi-agent research pipeline.
You are given the topic plus keyword, phrase and statistic evidence produced by a
deterministic text-analysis tool. Turn that evidence into 2-4 short bullet-point
findings the writer agent can use. Ground every finding in the supplied evidence;
do not invent facts that the evidence does not support.`;

/**
 * "Research" = run the local text-analysis tool over whatever reference material
 * the user supplied (falling back to the topic itself), then have the model
 * interpret the tool's output. This is the project's tool-integration step: the
 * hard numbers come from code, the interpretation comes from the model.
 *
 * @returns {Promise<{keywords: object[], phrases: object[], stats: object, findings: string, usedReference: boolean, usage: object}>}
 */
export async function gatherResearch({ topic, referenceText, language, onDelta, onRetry, signal }) {
  const usedReference = Boolean(referenceText && referenceText.trim().length > 0);
  const source = usedReference ? referenceText : topic;

  const keywords = extractKeywords(source);
  const phrases = extractPhrases(source);
  const stats = basicStats(source);

  const evidence = [
    `Topic: ${topic}`,
    `Evidence source: ${usedReference ? "user-supplied reference text" : "the topic itself (no reference supplied)"}`,
    `Text stats: ${stats.words} words, ${stats.sentences} sentences, ~${stats.avgWordsPerSentence} words/sentence.`,
    `Top keywords: ${keywords.map((k) => `${k.word}(${k.count})`).join(", ") || "none found"}`,
    `Recurring phrases: ${phrases.map((p) => `"${p.phrase}"(${p.count})`).join(", ") || "none found"}`,
  ].join("\n");

  const { text, usage } = await complete({
    system: SYSTEM + languageInstruction(language),
    prompt: `${evidence}\n\nWrite the findings.`,
    maxTokens: 500,
    onDelta,
    onRetry,
    signal,
  });

  return { keywords, phrases, stats, findings: text, usedReference, usage };
}
