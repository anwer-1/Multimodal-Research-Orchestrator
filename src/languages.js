/**
 * Language support for the whole system.
 *
 * One list drives everything: the UI locale, the text direction, and the
 * instruction appended to every agent's system prompt so the model answers in
 * the same language the user picked. Adding a language means adding one entry
 * here plus its dictionary in public/i18n.js - nothing else changes.
 */

export const LANGUAGES = {
  en: { code: "en", name: "English", nativeName: "English", dir: "ltr" },
  tr: { code: "tr", name: "Turkish", nativeName: "Türkçe", dir: "ltr" },
  ar: { code: "ar", name: "Arabic", nativeName: "العربية", dir: "rtl" },
};

export const DEFAULT_LANGUAGE = "en";

export const LANGUAGE_CODES = Object.keys(LANGUAGES);

/** Unknown or missing codes fall back to the default rather than throwing. */
export function normalizeLanguage(code) {
  if (typeof code !== "string") return DEFAULT_LANGUAGE;
  // Accept "tr-TR" / "ar-SA" style tags as well as bare codes.
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_CODES.includes(base) ? base : DEFAULT_LANGUAGE;
}

export function isRTL(code) {
  return LANGUAGES[normalizeLanguage(code)].dir === "rtl";
}

/**
 * Appended to every agent's system prompt.
 *
 * The agents' *instructions* stay in English on purpose - the models follow
 * them more reliably that way, and it keeps the prompts readable for whoever
 * maintains this. Only the produced text switches language.
 */
export function languageInstruction(code) {
  const lang = LANGUAGES[normalizeLanguage(code)];
  if (lang.code === DEFAULT_LANGUAGE) return "";

  return (
    `\n\nIMPORTANT - OUTPUT LANGUAGE: Write everything you produce in ` +
    `${lang.name} (${lang.nativeName}). This applies to the entire response. ` +
    `Do not translate proper nouns, code identifiers, or technical terms that ` +
    `have no established ${lang.name} equivalent - leave those as they are.`
  );
}

/**
 * The reviewer is a special case: its STATUS line is machine-parsed, so the
 * keywords must stay in English even when the human-readable reason does not.
 */
export function reviewerLanguageInstruction(code) {
  const lang = LANGUAGES[normalizeLanguage(code)];
  if (lang.code === DEFAULT_LANGUAGE) return "";

  return (
    `\n\nIMPORTANT - OUTPUT LANGUAGE: Write the REASON text in ` +
    `${lang.name} (${lang.nativeName}). The STATUS line is parsed by a program: ` +
    `keep the literal words "STATUS:", "approved" and "needs_revision" in ` +
    `English exactly as specified above.`
  );
}
