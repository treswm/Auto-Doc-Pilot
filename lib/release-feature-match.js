/**
 * Keeps per-article release analysis focused on the features an article was
 * actually matched to, and checks that every proposed edit comes from one of them.
 *
 * Why: when each article was shown the whole release, the model attached
 * loosely related features to unrelated articles (e.g. "update a customer's
 * number" cited for Migrations and SFTP articles). Pure functions, no API calls.
 */

export function normalizeFeature(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9'"]+/g, " ")
    .trim();
}

// "Section Header: Feature A" → candidate strings to look for in the notes text.
function titleVariants(title) {
  const full = String(title || "").trim();
  const parts = full.split(/\s*:\s+/);
  const variants = [full];
  if (parts.length > 1) variants.push(parts.slice(1).join(": "), parts[parts.length - 1]);
  return [...new Set(variants.filter((v) => v.length >= 4))];
}

/**
 * Finds where each feature title appears in the release notes and slices the
 * notes into one block of text per feature (title up to the next found title).
 * Returns Map<title, text>; titles that cannot be located are omitted.
 */
export function splitReleaseIntoFeatures(releaseNotes, featureTitles) {
  const text = String(releaseNotes || "");
  const lower = text.toLowerCase();
  // Every place each title appears. Release notes usually open with a table of
  // contents listing all titles, so the first mention is often not the section.
  const occurrences = [];
  for (const title of featureTitles || []) {
    for (const variant of titleVariants(title)) {
      const needle = variant.toLowerCase();
      const positions = [];
      for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) positions.push(at);
      if (positions.length) { occurrences.push({ title, positions }); break; }
    }
  }
  const everyPosition = [...new Set(occurrences.flatMap((item) => item.positions))].sort((x, y) => x - y);
  const nextAfter = (position) => everyPosition.find((other) => other > position) ?? text.length;
  // For each title, use the mention followed by the most text before the next
  // title mention — that is its real section, not a table-of-contents line.
  const starts = occurrences.map(({ title, positions }) => ({
    title,
    position: positions.reduce((best, position) => (nextAfter(position) - position > nextAfter(best) - best ? position : best), positions[0]),
  })).sort((x, y) => x.position - y.position);
  const unique = starts.filter((item, index) => index === 0 || item.position !== starts[index - 1].position);
  const sections = new Map();
  unique.forEach((item, index) => {
    const end = index + 1 < unique.length ? unique[index + 1].position : text.length;
    sections.set(item.title, text.slice(item.position, end).trim());
  });
  return sections;
}

function sameFeature(a, b) {
  const x = normalizeFeature(a);
  const y = normalizeFeature(b);
  if (!x || !y) return false;
  return x === y || x.endsWith(y) || y.endsWith(x) || (Math.min(x.length, y.length) >= 12 && (x.includes(y) || y.includes(x)));
}

/**
 * Builds the release-notes block for one article.
 * - matched features found in the notes → only their text, plus the titles of
 *   the other features (so the model knows they exist but cannot quote them)
 * - otherwise → the full notes (fallback), and edits must still name a feature
 */
export function buildFocusedReleaseNotes(releaseNotes, matchedFeatures, allFeatures) {
  const all = [...new Set([...(allFeatures || []), ...(matchedFeatures || [])].filter(Boolean))];
  const sections = splitReleaseIntoFeatures(releaseNotes, all);
  const matched = (matchedFeatures || [])
    .filter(Boolean)
    .map((title) => ({ title, text: sections.get(title) || null }))
    .filter((feature) => feature.text);

  if (!matched.length) {
    return {
      usedFallback: true,
      matched: [],
      allowedFeatures: all,
      sections,
      text: `RELEASE NOTES (this article was not matched to a specific feature, so the full notes are shown — be especially strict):\n${releaseNotes}`,
    };
  }

  const matchedTitles = new Set(matched.map((feature) => feature.title));
  const others = all.filter((title) => !matchedTitles.has(title));
  const text = [
    "RELEASE FEATURES MATCHED TO THIS ARTICLE (the only features you may use):",
    ...matched.map((feature) => `### ${feature.title}\n${feature.text}`),
    others.length
      ? `\nOTHER FEATURES IN THIS RELEASE (titles only, for awareness — never propose edits from these):\n${others.map((title) => `- ${title}`).join("\n")}`
      : "",
  ].join("\n\n");
  return { usedFallback: false, matched, allowedFeatures: matched.map((feature) => feature.title), sections, text };
}

/**
 * Every proposed edit must name a feature the article was matched to, and its
 * release evidence must come from that feature's own text.
 */
export function checkEditsMatchFeatures(proposedCopy, focus) {
  const entries = Array.isArray(proposedCopy) ? proposedCopy : [];
  for (const entry of entries) {
    const named = String(entry?.feature || "").trim();
    if (!named) return { ok: false, reason: "an edit did not say which release feature it comes from" };
    const allowed = focus.allowedFeatures.find((title) => sameFeature(title, named));
    if (!allowed) return { ok: false, reason: `an edit cites "${named}", which is not a feature this article was matched to` };
    const sectionText = focus.sections.get(allowed);
    const evidence = normalizeFeature(entry?.releaseEvidence);
    if (sectionText && evidence && !normalizeFeature(sectionText).includes(evidence)) {
      return { ok: false, reason: `an edit's release-note quote does not come from the "${allowed}" feature` };
    }
  }
  return { ok: true, reason: "" };
}

/** OpenAI reasoning models (gpt-5*, o-series) take different request settings. */
export function isReasoningModel(model) {
  return /^(gpt-5|gpt-6|o\d)/i.test(String(model || ""));
}

/**
 * Request settings that suit the model. Reasoning models reject temperature and
 * max_tokens: they take max_completion_tokens, which also counts their hidden reasoning,
 * so they get the output budget plus room to think.
 */
export function modelRequestSettings(model, { temperature, maxTokens, effort = "medium", reasoningTokens = 8000 }) {
  if (isReasoningModel(model)) {
    return { max_completion_tokens: maxTokens + reasoningTokens, reasoning_effort: effort };
  }
  return { temperature, max_tokens: maxTokens };
}

/** The model named by an environment variable, or the default when it is unset or blank. */
export function modelFromEnv(name, fallback) {
  return String(process.env[name] || "").trim() || fallback;
}
