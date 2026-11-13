/**
 * Help Center articles describe how the product works NOW. They never compare
 * with how it used to work. The scan once proposed "…update all cases matching
 * your filters in a single action, without the previous 100-case limit."
 * One rule, used by the analysis prompt, the section writer and the new-article
 * writer, plus a cheap check that catches it if a model slips.
 */

export const NO_HISTORY_RULE = `NO-HISTORY RULE: Write only how the product works now. Never mention what it used to do or a limit, option or behavior that no longer applies — do not use words like "previously", "no longer", "used to", "formerly", "until now", "without the old/previous limit", "now you can", "new", or "improved" to compare with the past, and do not name a number that was removed (for example a former "100-case limit"). If a limitation was removed, delete any sentence that states it and simply describe what users can do today. If the release is an improvement, state the improved capability plainly as a fact (for example "Update all cases that match your filters in a single action").`;

const HISTORY_PATTERNS = [
  /\bprevious(?:ly)?\b/i,
  /\bformerly\b/i,
  /\bno longer\b/i,
  /\bused to\b/i,
  /\buntil now\b/i,
  /\bbefore this (?:release|update|change)\b/i,
  /\b(?:old|former|earlier|prior) (?:limit|behavior|behaviour|version|workflow|process)\b/i,
  /\bnow (?:you|users|operators|admins)\s+can\b/i,
  /\bno more\b/i,
  /\bwithout (?:the|a) (?:old|previous|former|prior)\b/i,
];

function plain(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
}

/**
 * Sentences in `afterHtml` that compare with the past and were not already in
 * `beforeHtml` (wording the article already had is not our business here).
 */
export function findNewHistoryPhrases(beforeHtml, afterHtml) {
  const before = plain(beforeHtml).toLowerCase();
  const sentences = plain(afterHtml).split(/(?<=[.!?])\s+/);
  return sentences.filter((sentence) => sentence.length > 12
    && !before.includes(sentence.toLowerCase())
    && HISTORY_PATTERNS.some((pattern) => pattern.test(sentence)));
}
