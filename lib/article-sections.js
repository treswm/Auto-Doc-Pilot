/**
 * Finds the part of a Help Center article that a proposed edit targets, and
 * checks that a revision of that part did not quietly delete existing text.
 *
 * Why this exists (Release 2.91 failures):
 *  - Many articles use <h1> for their section headings; only <h2>-<h4> were read,
 *    so "Types of Roles" and "What does the Audit Log track?" were never found.
 *  - The scan sometimes names a section slightly differently from the article
 *    (punctuation, wording) or invents a sub-heading that is really bold text or
 *    a sentence inside a section. The edit's exact `sourceQuote` still pins down
 *    where it belongs, so it is used as a fallback and to narrow huge sections.
 *  - Zendesk articles contain empty "spacer" headings (<h2> </h2>) used as
 *    anchors. They are not section boundaries.
 * Pure functions, no API calls.
 */

export function normalizedHeading(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;|&rsquo;|&lsquo;|[‘’]/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// Punctuation-insensitive form: "What does the Audit Log track?" → "what does the audit log track"
function headingKey(value) {
  return normalizedHeading(value).replace(/[^a-z0-9]+/g, " ").trim();
}

export function plainText(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&rsquo;|&lsquo;|[‘’]/gi, "'")
    .replace(/&ldquo;|&rdquo;|[“”]/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function quoteKey(value) {
  return plainText(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** All non-empty headings (h1-h6), in document order. */
export function articleHeadings(html) {
  const headings = [];
  const matcher = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let match;
  while ((match = matcher.exec(String(html || "")))) {
    const text = normalizedHeading(match[2]);
    if (!text) continue; // spacer/anchor heading
    headings.push({ start: match.index, end: matcher.lastIndex, level: Number(match[1]), text, display: plainText(match[2]) });
  }
  return headings;
}

function sectionEnd(html, headings, index) {
  const heading = headings[index];
  const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level);
  return next ? next.start : String(html || "").length;
}

// Light stemming so "Closure"/"Close" and "Roles"/"Role" count as the same word.
function stem(word) {
  return word.length > 4 ? word.replace(/(ures?|ings?|ions?|ed|es|e|s)$/, "") : word;
}

function words(value) {
  return new Set(headingKey(value).split(" ").filter((word) => word.length > 2).map(stem));
}

/**
 * Index of the heading that best matches `sectionName`, or -1.
 * Exact → same words ignoring punctuation → one contains the other → close
 * word overlap. Anything ambiguous (two equally good matches) returns -1.
 */
export function findSectionHeading(headings, sectionName) {
  const target = normalizedHeading(sectionName);
  const targetKey = headingKey(sectionName);
  if (!targetKey) return -1;
  const unique = (indexes) => (indexes.length === 1 ? indexes[0] : -1);
  const all = headings.map((_, index) => index);

  const exact = all.filter((index) => headings[index].text === target);
  if (exact.length) return exact[0];
  const sameKey = all.filter((index) => headingKey(headings[index].text) === targetKey);
  if (sameKey.length) return sameKey[0];
  if (targetKey.length >= 8) {
    const contains = all.filter((index) => {
      const key = headingKey(headings[index].text);
      return key.length >= 8 && (key.includes(targetKey) || targetKey.includes(key));
    });
    if (contains.length) return unique(contains);
  }
  const targetWords = words(sectionName);
  if (targetWords.size < 2) return -1;
  let best = -1;
  let bestScore = 0;
  let tie = false;
  for (const index of all) {
    const candidate = words(headings[index].text);
    if (!candidate.size) continue;
    const shared = [...targetWords].filter((word) => candidate.has(word)).length;
    const score = (2 * shared) / (targetWords.size + candidate.size);
    if (score > bestScore) { best = index; bestScore = score; tie = false; }
    else if (score === bestScore) tie = true;
  }
  return bestScore >= 0.75 && !tie ? best : -1;
}

/** Smallest heading-to-next-heading blocks ("leaves") of the article. */
function leafBlocks(html, headings) {
  return headings.map((heading, index) => ({
    index,
    start: heading.start,
    end: index + 1 < headings.length ? headings[index + 1].start : String(html || "").length,
  }));
}

function blockContaining(html, blocks, quote) {
  const key = quoteKey(quote);
  if (key.length < 12) return null;
  return blocks.find((block) => quoteKey(html.slice(block.start, block.end)).includes(key)) || null;
}

/**
 * Where an edit group should be applied.
 * Returns { start, end, heading, matchedBy } or null.
 *  - heading: display text of the heading the returned HTML starts with
 *  - matchedBy: "heading" | "sourceQuote"
 * When the section is found and every sourceQuote sits in a smaller sub-part of
 * it, the range is narrowed to that sub-part, so a short edit to a long section
 * (e.g. "Types of Roles", 60k characters with sub-headings) stays small.
 */
export function locateEditRange(html, sectionName, sourceQuotes = []) {
  const source = String(html || "");
  const headings = articleHeadings(source);
  const blocks = leafBlocks(source, headings);
  const quotes = (sourceQuotes || []).filter((quote) => quoteKey(quote).length >= 12);

  const index = findSectionHeading(headings, sectionName);
  if (index !== -1) {
    const start = headings[index].start;
    const end = sectionEnd(source, headings, index);
    const found = quotes.map((quote) => blockContaining(source, blocks.filter((block) => block.start >= start && block.end <= end), quote));
    if (quotes.length && found.every(Boolean)) {
      const first = Math.min(...found.map((block) => block.index));
      const last = Math.max(...found.map((block) => block.index));
      return { start: blocks[first].start, end: blocks[last].end, heading: headings[first].display, matchedBy: "heading" };
    }
    return { start, end, heading: headings[index].display, matchedBy: "heading" };
  }

  // The named section does not exist: use the block that contains the quoted text.
  const found = quotes.map((quote) => blockContaining(source, blocks, quote));
  if (!quotes.length || !found.every(Boolean)) return null;
  const first = Math.min(...found.map((block) => block.index));
  const last = Math.max(...found.map((block) => block.index));
  return { start: blocks[first].start, end: blocks[last].end, heading: headings[first].display, matchedBy: "sourceQuote" };
}

/** Back-compatible: the full section for a heading name, or null. */
export function sectionRange(html, sectionName) {
  const headings = articleHeadings(html);
  const index = findSectionHeading(headings, sectionName);
  if (index === -1) return null;
  return { start: headings[index].start, end: sectionEnd(html, headings, index) };
}

function sentences(html) {
  return plainText(html)
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => quoteKey(sentence).length >= 25);
}

/**
 * What a revision dropped that it was not asked to change: existing sentences
 * (other than the ones an edit's sourceQuote marks for replacement) and images.
 */
export function findDroppedContent(beforeHtml, afterHtml, replaceableQuotes = []) {
  const after = quoteKey(afterHtml);
  const replaceable = (replaceableQuotes || []).map(quoteKey).filter((key) => key.length >= 12);
  const sentencesDropped = sentences(beforeHtml).filter((sentence) => {
    const key = quoteKey(sentence);
    if (after.includes(key)) return false;
    return !replaceable.some((quote) => quote.includes(key) || key.includes(quote));
  });
  const images = (value) => (String(value || "").match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi) || [])
    .map((tag) => tag.match(/src\s*=\s*["']([^"']+)["']/i)[1]);
  const afterImages = new Set(images(afterHtml));
  const imagesDropped = images(beforeHtml).filter((src) => !afterImages.has(src));
  return { sentences: sentencesDropped, images: imagesDropped };
}
