/**
 * Release Notes API Endpoints
 * Handles saving release notes and extracting keywords with OpenAI
 */

import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import multer from "multer";
import PDFDocument from "pdfkit";
import { requireAuth, requireLocalAdmin } from "../middleware/requireAuth.js";
import { processReleasePDF, cleanupUpload } from "../lib/pdf-processor.js";
import { extractScreenshots } from "../lib/screenshot-extractor.js";
import { extractRelevantContent, htmlToText, processArticleFromUrl } from "../lib/article-processor.js";
import { sanitizeAndParseJson } from "../lib/json-sanitizer.js";
import { chatCompletionWithRetry, OpenAIError } from "../lib/openai-retry.js";
import {
  fetchSections,
  fetchArticlesBySection,
  fetchArticle,
  createArticle,
  uploadInlineArticleImage,
  updateArticleBody,
  searchArticles,
} from "../lib/zendesk-api.js";
import { getCurrentBrand } from "../config/zendesk.js";
import { buildFocusedReleaseNotes, checkEditsMatchFeatures, isReasoningModel, modelFromEnv, modelRequestSettings } from "../lib/release-feature-match.js";
import { reviewDropsEnabled, createArticleReviewDrop, createReviewIndexDrop } from "../lib/review-drop.js";
import { NO_HISTORY_RULE, findNewHistoryPhrases } from "../lib/wording-rules.js";
import { normalizedHeading, articleHeadings, sectionRange, locateEditRange, findDroppedContent } from "../lib/article-sections.js";

const router = express.Router();

function normalizeEvidenceText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// A recommendation is useful only when it can point to both the existing text
// that is wrong/incomplete and the release-note statement that changes it.
// This blocks generic rewrites such as replacing a section with the same content
// plus vague wording about "enhanced AI capabilities".
function hasTraceableChangeEvidence(analysis, articleText, releaseNotes) {
  const entries = Array.isArray(analysis?.proposedCopy) ? analysis.proposedCopy : [];
  if (entries.length === 0) return false;

  const article = normalizeEvidenceText(articleText);
  const release = normalizeEvidenceText(releaseNotes);
  return entries.every((entry) => {
    const sourceQuote = normalizeEvidenceText(entry?.sourceQuote);
    const releaseEvidence = normalizeEvidenceText(entry?.releaseEvidence);
    return sourceQuote.length >= 12 && releaseEvidence.length >= 12
      && article.includes(sourceQuote)
      && release.includes(releaseEvidence);
  });
}

function loadArticleWriterProfile() {
  const profilePath = path.join(process.cwd(), "config", "article-writer-context.json");
  try {
    return JSON.parse(fs.readFileSync(profilePath, "utf8"));
  } catch (err) {
    throw new Error(`Could not load the Article Writer profile: ${err.message}`);
  }
}

function draftCopyTitle(title, version) {
  return `${title}${version ? ` — ${version} draft` : " — Draft"}`.slice(0, 120);
}

function extractHtmlResponse(content) {
  let html = String(content || "").trim()
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!html) throw new Error("OpenAI returned no article HTML.");
  return html;
}

function textFromHtml(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

// Heading lookup + dropped-content checks live in lib/article-sections.js.
export { sectionRange };

export function assertRevisionPreservesStructure(originalHtml, revisedHtml) {
  const count = (headings) => headings.reduce((counts, heading) => {
    counts.set(heading.text, (counts.get(heading.text) || 0) + 1);
    return counts;
  }, new Map());
  const original = count(articleHeadings(originalHtml));
  const revised = count(articleHeadings(revisedHtml));
  for (const [heading, originalCount] of original) {
    if ((revised.get(heading) || 0) < originalCount) {
      throw new Error(`Safety check stopped the update because it would remove the existing "${heading}" heading.`);
    }
  }
  const originalTextLength = textFromHtml(originalHtml).length;
  const revisedTextLength = textFromHtml(revisedHtml).length;
  if (originalTextLength && revisedTextLength < originalTextLength * 0.9) {
    throw new Error("Safety check stopped the update because it would remove too much existing article content.");
  }
}

function saveArticleBackup(article) {
  const backupDir = path.join(process.cwd(), "local-data", "zendesk-backups");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const safeTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `${article.id}-${safeTimestamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({
    articleId: article.id,
    title: article.title,
    locale: article.locale || "en-us",
    backedUpAt: new Date().toISOString(),
    body: article.body || "",
  }, null, 2), { mode: 0o600 });
  return backupPath;
}

function assertSafeHtml(html, label) {
  const value = String(html || "");
  if (/<(?:script|style|iframe|object|embed|form)\b/i.test(value)) {
    throw new Error(`Safety check stopped the ${label}: generated HTML contains an unsupported element.`);
  }
  if (/\son\w+\s*=/i.test(value) || /javascript\s*:/i.test(value)) {
    throw new Error(`Safety check stopped the ${label}: generated HTML contains an unsafe attribute.`);
  }
}

function bodyHash(body) {
  return crypto.createHash("sha256").update(String(body || "")).digest("hex");
}

// `changeLog` (optional) receives one entry per revised section — the exact
// before/after HTML plus the edits applied — so a review Drop can be built.
export async function reviseArticleSections({ originalHtml, proposedCopy, releaseNotes, profile, articleTitle, changeLog }) {
  let revisedHtml = originalHtml;
  const editsBySection = new Map();
  for (const edit of proposedCopy) {
    const named = String(edit?.section || "").trim();
    if (!named) throw new Error("A proposed edit is missing its target section.");
    // Group by the heading the edit actually resolves to, so two edits that name
    // the same place differently are revised together in one pass.
    const section = locateEditRange(originalHtml, named, [edit?.sourceQuote])?.heading || named;
    if (!editsBySection.has(section)) editsBySection.set(section, []);
    editsBySection.get(section).push(edit);
  }

  for (const [section, edits] of editsBySection) {
    const quotes = edits.map((edit) => edit.sourceQuote).filter(Boolean);
    const range = locateEditRange(revisedHtml, section, quotes);
    if (!range) throw new Error(`Could not locate the "${section}" section in the current article (no matching heading, and the quoted article text was not found). No live update was made.`);
    const heading = range.heading;
    const currentSectionHtml = revisedHtml.slice(range.start, range.end);
    const baseMessages = [
      { role: "system", content: `You are the Hi Marley Help Center article writer. Return only the complete revised HTML for the supplied article section, including its original heading. Do not return JSON or a Markdown code fence. Preserve all correct HTML, links, images, tables, and formatting in this section. Apply only the supported edits. Keep every existing sentence and image unless an edit's sourceQuote marks that exact text for replacement. When a change applies only to some customers, case types, or channels, add a sentence or note instead of rewriting text that is still true for everyone else. ${NO_HISTORY_RULE} Follow this writer profile:\n${JSON.stringify(profile, null, 2)}` },
      { role: "user", content: `Article: ${articleTitle}\n\nRelease notes:\n${releaseNotes}\n\nTarget section: ${heading}${normalizedHeading(heading) !== normalizedHeading(section) ? ` (the edits call it "${section}")` : ""}\n\nRequested edits:\n${JSON.stringify(edits, null, 2)}\n\nCurrent section HTML:\n${currentSectionHtml}` },
    ];
    let replacement = null;
    let dropped = null;
    let history = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const messages = attempt === 0 ? baseMessages : [
        ...baseMessages,
        { role: "assistant", content: replacement },
        { role: "user", content: `Fix these problems and return the full section again.${dropped.sentences.length || dropped.images.length ? `\nYour revision deleted existing content that no edit asked to change. Restore exactly:\n${[...dropped.sentences.map((sentence) => `- Sentence: ${sentence}`), ...dropped.images.map((src) => `- Image: ${src}`)].join("\n")}` : ""}${history.length ? `\nThese sentences compare with how the product used to work. Rewrite each to state only how it works today (drop any mention of the old limit or behavior):\n${history.map((sentence) => `- ${sentence}`).join("\n")}` : ""}` },
      ];
      const draftModel = modelFromEnv("RELEASE_DRAFT_MODEL", "gpt-5.5");
      const completion = await chatCompletionWithRetry({
        model: draftModel,
        ...modelRequestSettings(draftModel, { temperature: 0.2, maxTokens: 8000, effort: process.env.RELEASE_DRAFT_EFFORT || "medium" }),
        messages,
      }, { label: `Revising "${heading}" in "${articleTitle}"`, maxTotalWaitMs: 240_000 });
      if (completion.choices?.[0]?.finish_reason === "length") throw new Error(`The "${heading}" update was too long to complete. No live update was made.`);
      replacement = extractHtmlResponse(completion.choices?.[0]?.message?.content);
      assertSafeHtml(replacement, `"${heading}" update`);
      if (!articleHeadings(replacement).some((candidate) => candidate.text === normalizedHeading(heading))) {
        throw new Error(`The generated "${heading}" update did not include its original heading. No live update was made.`);
      }
      dropped = findDroppedContent(currentSectionHtml, replacement, quotes);
      history = findNewHistoryPhrases(currentSectionHtml, replacement);
      if (!dropped.sentences.length && !dropped.images.length && !history.length) break;
    }
    if (history.length) console.warn(`⚠️  "${heading}" still compares with past behavior after a retry: ${history[0]}`);
    if (dropped.sentences.length || dropped.images.length) {
      const what = [
        ...dropped.sentences.slice(0, 3).map((sentence) => `"${sentence.length > 120 ? `${sentence.slice(0, 117)}..." ` : `${sentence}"`}`),
        dropped.images.length ? `${dropped.images.length} image${dropped.images.length === 1 ? "" : "s"}` : "",
      ].filter(Boolean).join("; ");
      throw new Error(`Safety check stopped the "${heading}" update because it would delete existing text that no edit asked to change: ${what}. No live update was made.`);
    }
    if (textFromHtml(currentSectionHtml).length && textFromHtml(replacement).length < textFromHtml(currentSectionHtml).length * 0.6) {
      throw new Error(`Safety check stopped the "${heading}" update because it removed too much of that section.`);
    }
    revisedHtml = `${revisedHtml.slice(0, range.start)}${replacement}${revisedHtml.slice(range.end)}`;
    assertRevisionPreservesStructure(originalHtml, revisedHtml);
    if (Array.isArray(changeLog)) changeLog.push({ section: heading, edits, before: currentSectionHtml, after: replacement });
  }
  return revisedHtml;
}

async function permissionGroupForSection(sectionId) {
  const articles = await fetchArticlesBySection(sectionId);
  const permissionGroupId = articles.find((article) => article.permission_group_id)?.permission_group_id;
  if (!permissionGroupId) {
    throw new Error("Could not determine a permission group for this Zendesk section. Choose a section that already contains an article or configure ZENDESK_PERMISSION_GROUP_ID.");
  }
  return permissionGroupId;
}

// Builds the system prompt + user message for release impact analysis.
// Used by both /analyze-impact (API call) and /manual-prompt (export for ChatGPT).
async function buildAnalyzeImpactMessages(releaseNotes, pdfImageData) {
  let productContextForAnalysis = "";
  try {
    const productContextData = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "config", "product-context.json"), "utf-8")
    );
    const rules = productContextData.releaseToDocRules || [];
    if (rules.length > 0) {
      productContextForAnalysis = "\n\nHI MARLEY PRODUCT KNOWLEDGE (apply these rules when deciding which articles to recommend):\n";
      for (const rule of rules) productContextForAnalysis += `- ${rule}\n`;
    }
  } catch (e) {}

  let trainingContext = "";
  try {
    const trainingData = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "config", "training-examples.json"), "utf-8")
    );
    const examples = trainingData.releaseExamples || [];
    if (examples.length > 0) {
      trainingContext = `\n\nHere are real examples of how a human reviewer mapped release features to Help Center articles. Use these to calibrate your recommendations:\n`;
      for (const ex of examples) {
        trainingContext += `\n--- Example (${ex.releaseVersion}) ---`;
        trainingContext += `\nRelease Feature: "${ex.releaseFeature}"`;
        trainingContext += `\nHuman Decision: ${ex.humanDecision === "create_new" ? "CREATE NEW ARTICLE" : "UPDATE EXISTING ARTICLE"}`;
        trainingContext += `\nArticle: "${ex.articleTitle}" (${ex.articleUrl})`;
        trainingContext += `\nWhat Changed: ${ex.whatChanged}`;
        trainingContext += `\nSection Affected: ${ex.sectionAffected}`;
        trainingContext += `\nWhy This Article: ${ex.whyThisArticle}`;
        trainingContext += `\nSearch Queries That Worked: ${ex.searchQueriesThatWork.join(", ")}`;
        if (ex.noExistingArticle) {
          trainingContext += `\nNote: No existing article was found — a new one was created and placed in: ${ex.articlePlacement}`;
        }
        trainingContext += `\n`;
      }
      const patterns = trainingData.patterns || {};
      if (patterns.updateExisting) {
        trainingContext += `\nSignals that an EXISTING article should be updated:\n`;
        for (const s of patterns.updateExisting.signals) trainingContext += `- ${s}\n`;
      }
      if (patterns.createNew) {
        trainingContext += `\nSignals that a NEW article should be created:\n`;
        for (const s of patterns.createNew.signals) trainingContext += `- ${s}\n`;
      }
      if (patterns.doNotMatch) {
        trainingContext += `\nCRITICAL — Common mistakes to AVOID:\n`;
        for (const s of patterns.doNotMatch.signals) trainingContext += `- ${s}\n`;
      }
      const negativeExamples = trainingData.negativeExamples || [];
      if (negativeExamples.length > 0) {
        trainingContext += `\n--- INCORRECT MATCHES TO LEARN FROM ---\n`;
        for (const neg of negativeExamples) {
          trainingContext += `\nRelease Feature: "${neg.releaseFeature}"`;
          if (neg.incorrectlyFlaggedArticle) {
            trainingContext += `\nINCORRECTLY matched to: "${neg.incorrectlyFlaggedArticle}"`;
          } else if (neg.incorrectIncidentDescription) {
            trainingContext += `\nIncorrect behavior: ${neg.incorrectIncidentDescription}`;
          }
          trainingContext += `\nWhy this was WRONG: ${neg.whyItWasWrong}`;
          trainingContext += `\nLesson: ${neg.lesson}\n`;
        }
      }
    }
  } catch (err) {}

  let imageContext = "";
  if (pdfImageData && pdfImageData.imageCount > 0) {
    imageContext = `\n\nIMPORTANT — IMAGE/SCREENSHOT DETECTION:
This release notes PDF contains ${pdfImageData.imageCount} images/screenshots${pdfImageData.totalPages ? ` across ${pdfImageData.totalPages} pages` : ''}.
The following feature sections appear to contain UI screenshots in the release notes PDF, suggesting these features may have visual UI changes:
${pdfImageData.sectionsWithImages.map(s => `- ${s}`).join("\n")}

For articles affected by these features, consider setting "screenshotUpdateNeeded": true. Treat these as hints based on image proximity in the PDF — the per-article analysis should make the final determination based on actual article content.`;
  }

  const systemPrompt = `You are a Help Center content strategist for Hi Marley's Zendesk Help Center. Hi Marley is an insurance communication platform.

Given release notes, analyze what features are being added/changed and what documentation needs updates.
${productContextForAnalysis}
HI MARLEY ARTICLE CATEGORIES — match features to the correct category only:
- OPERATOR/ADJUSTER UI: Inbox, Cases, Messaging, Quick Filters, Tags, Templates, Address Case, Personal Settings, Auto Replies → affects only operator-facing guides. NEVER affects API docs, webhooks, or integration setup articles. NOTE: "Managing Your Personal Settings" and "Auto Replies" articles are OPERATOR/ADJUSTER UI — they document personal settings (away status, profile dropdown) and auto-reply behavior. Flag them for any operator-facing UI change to those areas.
- ADMIN/ORG SETTINGS: Organization settings, Feature flags, LOB configuration, Auto-Close → affects only admin settings articles. NEVER affects the Inbox article or operator workflow guides.
  ADMIN SETTINGS SUBSECTIONS: Admin Settings is divided into subsections (Notifications, Security, Branding, Integrations, etc.). When recommending an existing article to update, match it to ONLY the specific subsection the feature belongs to — e.g. a Security/OAuth feature maps to the Security article only, NOT the Notifications article. Do not cross-match subsections.
- POLICYHOLDER EXPERIENCE: Opt-in/opt-out keywords, Welcome messages, Texting consent → affects only policyholder-facing guides and opt-in workflow articles.
- INTEGRATIONS (ClaimCenter, Mitchell, Salesforce, Guidewire, etc.): ONLY affects the specific integration's own setup or config article. A change to inbox UI does NOT affect any integration article.
- API/WEBHOOKS/DEVELOPER: ONLY affects API reference or webhook documentation. Operator or admin UI changes do NOT affect these.

IMPORTANT RULES:
1. Be SELECTIVE — only recommend articles that are ACTUALLY affected by each feature. Do NOT list every article for every feature.
2. Match features to articles in the same product category (see above). A notification badge change → Inbox article only, not webhooks. An opt-in keyword change → opt-in/opt-out article only, not API docs.
3. For each recommended article, decide: should an existing article be UPDATED, or should a NEW article be CREATED?
4. Be SPECIFIC about what sections of the article need changing and why.
5. Generate search queries that will find the RIGHT article without flooding results with false positives — see strict rules below.
6. BUG FIXES — include in featureChanges, but only recommend an article update if the fix changes behavior that was previously documented as working correctly. Pure UI display bugs, dropdown glitches, or back-end data bugs typically do not need documentation changes. Only flag a bug fix if it changes a user-facing workflow described in the Help Center.
7. USE AVAILABILITY SCOPE — each feature may include "Available to:" (e.g., "System Admins only", "All carriers", "SSO-enabled organizations using the Public API"). Use this to narrow down affected article categories: admin-only features affect admin articles; API/SSO/developer features affect developer docs; all-carriers features affect general operator guides.
8. NEW UI SECTIONS — if a release note mentions a new menu path, tab, or settings section (e.g., "Admin Settings → Security", "a new section within the Organization tab") that sounds like it hasn't existed before, treat that as a CREATE NEW article recommendation. Do not assume an article exists just because it's in a familiar area. When in doubt, recommend creating a new article for any newly-named section.
9. API FIELD ADDITIONS — if a release note for a Contact or Case field includes phrases like "set and retrieved via API", "supported via API", "fully supported via API", "available via API", or "returned in API responses", that is the explicit signal to flag API and webhook documentation. Generate search queries targeting the relevant resource and event (e.g., "contact updated", "contact API", "event ID contact" for a Contact field; "case API", "case updated" for a Case field). The correct payload field name for Contact Prefix is "contactPrefix" (not "prefix"). For other API changes (non-Contact/Case), flag all articles that document the affected API action (create, update, get, list) and generate queries targeting the specific resource and action.
10. UI ELEMENT CHANGES — if a release note describes a change to a named UI element (e.g., "Personal Settings Dropdown", "profile avatar", "a new button", "sidebar panel", "modal dialog", "toggle"), set screenshotUpdateNeeded: true for ANY article recommendation that documents that area of the UI. A named UI element change is a strong signal that the article's screenshots are outdated.
${trainingContext}

SEARCH QUERY RULES — follow these exactly:
- Use 1–2 queries per major feature (Features and Feature Enhancements). Bug fixes only get a query if the fix changes a documented workflow.
- Scale total queries to the release size: up to 5 features → max 10 queries; 6–10 features → max 14 queries; 11+ features → max 18 queries.
- Each query must be 1-3 words ONLY — never a full phrase or sentence
- Each query must be specific to a SINGLE feature — one query per feature concept
- FORBIDDEN as standalone queries (too generic, match hundreds of articles): "notification", "settings", "update", "case", "message", "admin", "operator", "integration"
- ALLOWED: the actual feature name or UI element (e.g., "address case", "away status", "feature audit log", "contact prefix", "opt-in oui", "OAuth API")
- DO NOT generate queries that would search integration, API, or partner docs for a webapp UI change. EXCEPTION: if the release notes include phrases like "set and retrieved via API", "supported via API", "fully supported via API", "available via API", or "returned in API responses" for a Contact or Case field, ALSO generate "contact updated" and "contact API" queries — the explicit API language in the release notes is the signal. For all other webapp UI changes that do not contain this language, only include API/webhook queries if the release EXPLICITLY states those are changing.
- If in doubt, use FEWER queries. 5 precise queries are better than 10 broad ones.

Return ONLY a valid JSON object (no markdown, no code blocks). IMPORTANT: If any field contains quotes or JSON examples, escape them with backslashes (e.g., \"value\").

Return with exactly these fields:
{
  "featureChanges": ["Section Header: Feature Name", "Another Feature"],
  "recommendedArticles": [
    {
      "title": "Exact or likely article title",
      "url": "https://himarley.zendesk.com/hc/en-us/articles/... (include ONLY if you are certain of the URL from training examples — omit otherwise)",
      "action": "update_existing",
      "reason": "Specific explanation of what content needs to change and why",
      "sectionToUpdate": ["Section 1", "Section 2 if the feature spans multiple parts of the article — list all affected sections"],
      "relatedFeatures": ["Section Header: Feature Name"],
      "searchQueries": ["query 1", "query 2"],
      "screenshotUpdateNeeded": false
    },
    {
      "title": "Suggested title for new article",
      "action": "create_new",
      "reason": "Why a new article is needed and what it should cover",
      "suggestedPlacement": "Help Center category > section path",
      "relatedFeatures": ["Another Feature"],
      "searchQueries": ["query for new article"]
    }
  ],
  "searchQueries": ["address case", "away status", "feature audit log"]
}

IMPORTANT NOTES ON featureChanges and relatedFeatures:
- In "featureChanges", use the FULL release notes section title. If the feature appears under a parent section header (e.g., "Focus on What Needs to be Addressed"), include it: "Focus on What Needs to be Addressed: Address Case Now Generally Available (GA)". If there is no parent header, use the feature name as-is.
- In each recommendedArticle's "relatedFeatures", use the EXACT same strings you used in "featureChanges" — they must match character-for-character so the system can link them.
- In each recommendedArticle's "searchQueries", list the 1-3 word search queries used to find that specific article (a subset of the top-level "searchQueries" list).`;

  const userContent = imageContext
    ? `${imageContext.trimStart()}\n\nAnalyze this release and identify what Help Center articles need updating:\n\n${releaseNotes}`
    : `Analyze this release and identify what Help Center articles need updating:\n\n${releaseNotes}`;

  return { systemPrompt, userContent };
}

// Configure multer for PDF uploads
const upload = multer({
  dest: path.join(process.cwd(), "uploads"),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("Only PDF files are allowed"), false);
    }
  },
});

/**
 * GET /api/release-notes/input
 * Retrieve the current release notes and version
 */
router.get("/input", requireAuth, (req, res) => {
  try {
    const releaseNotes = req.session?.releaseNotes || "";
    const version = req.session?.releaseVersion || "";
    const addedAt = req.session?.releaseVersionTimestamp || null;
    const processedAt = req.session?.releaseProcessedAt || null;
    const extractedKeywords = req.session?.extractedKeywords || [];

    res.json({
      success: true,
      releaseNotes,
      version,
      addedAt,
      processedAt,
      extractedKeywords,
    });
  } catch (err) {
    console.error("Error retrieving release notes:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/upload-pdf
 * Upload release notes as a PDF file
 * Extracts text and detects images for screenshot flagging
 */
router.post("/upload-pdf", requireAuth, upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: "No PDF file uploaded" });
    }

    const version = req.body.version || "";
    if (!version.trim()) {
      cleanupUpload(req.file.path);
      return res.status(400).json({ success: false, error: "Version is required" });
    }

    console.log(`📄 Processing uploaded PDF: ${req.file.originalname} (${(req.file.size / 1024).toFixed(1)}KB)`);

    // Process the PDF
    const result = await processReleasePDF(req.file.path);

    // Store in session (same as text input)
    req.session.releaseNotes = result.text;
    req.session.releaseVersion = version;
    req.session.releaseAddedAt = new Date().toISOString();
    req.session.releaseProcessedAt = null;

    // Store image detection data
    req.session.pdfImageData = {
      imageCount: result.imageCount,
      totalPages: result.totalPages,
      sectionsWithImages: result.sectionsWithImages,
      originalFilename: req.file.originalname,
    };

    console.log(`✅ PDF processed: ${result.totalPages} pages, ${result.imageCount} images`);
    if (result.sectionsWithImages.length > 0) {
      console.log(`📸 Sections with images: ${result.sectionsWithImages.join(", ")}`);
    }

    // Extract the actual embedded screenshots while the PDF is still on disk.
    // These power the "Build Release Notes Doc with Screenshots" feature.
    // Failure here must not break the normal analysis flow.
    let screenshotCount = 0;
    try {
      const safeVersion = String(version).replace(/[^a-zA-Z0-9._-]/g, "_") || "release";
      const outDir = path.join(process.cwd(), "output", "release-screenshots", safeVersion);
      // Clear any prior extraction for this version so stale shots don't linger
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {}
      const shots = await extractScreenshots(req.file.path, { outDir });
      req.session.pdfScreenshots = shots.map((s) => ({
        page: s.page,
        index: s.index,
        width: s.width,
        height: s.height,
        path: s.path,
        file: s.path ? path.basename(s.path) : null,
        pageHeading: s.pageHeading,
        pageText: s.pageText,
      }));
      req.session.pdfScreenshotVersion = safeVersion;
      screenshotCount = shots.length;
    } catch (shotErr) {
      console.error("Screenshot extraction failed (analysis unaffected):", shotErr.message);
      req.session.pdfScreenshots = [];
    }

    // Clean up the uploaded file
    cleanupUpload(req.file.path);

    res.json({
      success: true,
      text: result.text,
      totalPages: result.totalPages,
      imageCount: result.imageCount,
      sectionsWithImages: result.sectionsWithImages,
      screenshotCount,
      version,
      addedAt: req.session.releaseAddedAt,
    });
  } catch (err) {
    // Clean up file on error
    if (req.file) cleanupUpload(req.file.path);
    console.error("Error processing PDF:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/fetch-from-url
 * Fetch a Zendesk Help Center article by URL (e.g. the release notes article),
 * extract its text and detect images, then store in session for analysis.
 * Body: { url: string, version: string }
 */
router.post("/fetch-from-url", requireAuth, async (req, res) => {
  try {
    const { url, version } = req.body;

    if (!url || typeof url !== "string") {
      return res.status(400).json({ success: false, error: "url is required" });
    }
    if (!version || !version.trim()) {
      return res.status(400).json({ success: false, error: "version is required" });
    }

    const result = await processArticleFromUrl(url);

    // Store in session — same shape as text/PDF input
    req.session.releaseNotes = result.text;
    req.session.releaseVersion = version;
    req.session.releaseAddedAt = new Date().toISOString();
    req.session.releaseProcessedAt = null;

    // Store image detection data
    req.session.pdfImageData = {
      imageCount: result.imageCount,
      totalPages: null, // n/a for articles
      sectionsWithImages: result.sectionsWithImages,
      originalFilename: result.title,
      source: "article",
    };

    res.json({
      success: true,
      text: result.text,
      title: result.title,
      articleId: result.articleId,
      imageCount: result.imageCount,
      sectionsWithImages: result.sectionsWithImages,
      version,
      addedAt: req.session.releaseAddedAt,
    });
  } catch (err) {
    console.error("Error fetching article from URL:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/input
 * Save the release notes and version
 * Body: { releaseNotes: string, version: string }
 */
router.post("/input", requireAuth, (req, res) => {
  try {
    const { releaseNotes, version, markProcessed } = req.body;

    // Handle marking as processed
    if (markProcessed) {
      req.session.releaseProcessedAt = new Date().toISOString();
      console.log(`✅ Release marked as processed at ${req.session.releaseProcessedAt}`);
      return res.json({
        success: true,
        message: "Release marked as processed",
        processedAt: req.session.releaseProcessedAt,
      });
    }

    if (typeof releaseNotes !== "string") {
      return res.status(400).json({
        success: false,
        error: "releaseNotes must be a string",
      });
    }

    if (!version || typeof version !== "string") {
      return res.status(400).json({
        success: false,
        error: "version is required and must be a string",
      });
    }

    // Save to session (in production, save to database with timestamp)
    req.session.releaseNotes = releaseNotes;
    req.session.releaseVersion = version;
    req.session.releaseVersionTimestamp = new Date().toISOString();

    console.log(
      `✅ Release notes added (v${version}, ${releaseNotes.length} characters)`
    );

    res.json({
      success: true,
      message: "Release notes added successfully",
      version,
      length: releaseNotes.length,
      addedAt: req.session.releaseVersionTimestamp,
    });
  } catch (err) {
    console.error("Error saving release notes:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/extract-keywords
 * Extract keywords from release notes using OpenAI
 * Body: { releaseNotes: string }
 */
router.post("/extract-keywords", requireAuth, async (req, res) => {
  try {
    const { releaseNotes } = req.body;

    if (!releaseNotes || typeof releaseNotes !== "string") {
      return res.status(400).json({
        success: false,
        error: "releaseNotes is required and must be a string",
      });
    }

    // Validate OpenAI API key
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENAI_API_KEY in environment variables");
    }

    console.log(`🤖 Extracting keywords from release notes...`);

    // Build the system prompt
    const systemPrompt = `You are a Help Center content strategist. Given release notes, extract the
key features, components, and topics that might require Help Center article updates.

Return ONLY a comma-separated list of keywords (no explanations, no numbered list).
Focus on: new features, changed components, APIs, integrations, services.
Limit to 8-12 most important keywords.
Keep keywords concise (1-3 words each).`;

    // Call OpenAI API
    const openaiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: `Extract keywords from these release notes:\n\n${releaseNotes}`,
          },
        ],
        temperature: 0.3,
        max_tokens: 200,
      }),
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.json();
      throw new Error(`OpenAI API error: ${error.error?.message || "Unknown error"}`);
    }

    const data = await openaiResponse.json();
    const keywordsText = data.choices[0].message.content.trim();
    
    // Parse keywords from comma-separated text
    const keywords = keywordsText
      .split(",")
      .map((k) => k.trim())
      .filter((k) => k.length > 0)
      .slice(0, 15); // Limit to 15 keywords

    // Store keywords in session for later use
    req.session.extractedKeywords = keywords;

    // Return keywords in both array and comma-separated formats
    const keywordsForSearch = keywords.join(", ");

    console.log(
      `✅ Keywords extracted: [${keywords.join(", ")}]`
    );

    res.json({
      success: true,
      keywords,
      keywordsForSearch,
      count: keywords.length,
      tokens: data.usage.total_tokens,
    });
  } catch (err) {
    console.error("Keyword extraction error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/analyze-impact
 * Intelligent release analysis: identify affected features and recommend articles to update
 * Body: { releaseNotes: string }
 * Returns: { affectedFeatures: [], recommendedArticles: [], searchQueries: [] }
 */
router.post("/analyze-impact", requireAuth, async (req, res) => {
  try {
    const { releaseNotes } = req.body;

    if (!releaseNotes || typeof releaseNotes !== "string") {
      return res.status(400).json({
        success: false,
        error: "releaseNotes is required and must be a string",
      });
    }

    // Validate OpenAI API key
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENAI_API_KEY in environment variables");
    }

    console.log(`🤖 Analyzing release impact...`);

    // Load product context rules
    let productContextForAnalysis = "";
    try {
      const productContextData = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "config", "product-context.json"), "utf-8")
      );
      const rules = productContextData.releaseToDocRules || [];
      if (rules.length > 0) {
        productContextForAnalysis = "\n\nHI MARLEY PRODUCT KNOWLEDGE (apply these rules when deciding which articles to recommend):\n";
        for (const rule of rules) {
          productContextForAnalysis += `- ${rule}\n`;
        }
      }
    } catch (e) {
      // product-context.json not available — continue without it
    }

    // Load training examples for few-shot learning
    let trainingContext = "";
    try {
      const trainingData = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "config", "training-examples.json"), "utf-8")
      );
      const examples = trainingData.releaseExamples || [];
      if (examples.length > 0) {
        trainingContext = `\n\nHere are real examples of how a human reviewer mapped release features to Help Center articles. Use these to calibrate your recommendations:\n`;
        for (const ex of examples) {
          trainingContext += `\n--- Example (${ex.releaseVersion}) ---`;
          trainingContext += `\nRelease Feature: "${ex.releaseFeature}"`;
          trainingContext += `\nHuman Decision: ${ex.humanDecision === "create_new" ? "CREATE NEW ARTICLE" : "UPDATE EXISTING ARTICLE"}`;
          trainingContext += `\nArticle: "${ex.articleTitle}" (${ex.articleUrl})`;
          trainingContext += `\nWhat Changed: ${ex.whatChanged}`;
          trainingContext += `\nSection Affected: ${ex.sectionAffected}`;
          trainingContext += `\nWhy This Article: ${ex.whyThisArticle}`;
          trainingContext += `\nSearch Queries That Worked: ${ex.searchQueriesThatWork.join(", ")}`;
          if (ex.noExistingArticle) {
            trainingContext += `\nNote: No existing article was found — a new one was created and placed in: ${ex.articlePlacement}`;
          }
          trainingContext += `\n`;
        }

        // Add patterns
        const patterns = trainingData.patterns || {};
        if (patterns.updateExisting) {
          trainingContext += `\nSignals that an EXISTING article should be updated:\n`;
          for (const signal of patterns.updateExisting.signals) {
            trainingContext += `- ${signal}\n`;
          }
        }
        if (patterns.createNew) {
          trainingContext += `\nSignals that a NEW article should be created:\n`;
          for (const signal of patterns.createNew.signals) {
            trainingContext += `- ${signal}\n`;
          }
        }
        if (patterns.doNotMatch) {
          trainingContext += `\nCRITICAL — Common mistakes to AVOID:\n`;
          for (const signal of patterns.doNotMatch.signals) {
            trainingContext += `- ${signal}\n`;
          }
        }

        // Add negative examples (what NOT to match)
        const negativeExamples = trainingData.negativeExamples || [];
        if (negativeExamples.length > 0) {
          trainingContext += `\n--- INCORRECT MATCHES TO LEARN FROM ---\n`;
          for (const neg of negativeExamples) {
            trainingContext += `\nRelease Feature: "${neg.releaseFeature}"`;
            if (neg.incorrectlyFlaggedArticle) {
              trainingContext += `\nINCORRECTLY matched to: "${neg.incorrectlyFlaggedArticle}"`;
            } else if (neg.incorrectIncidentDescription) {
              trainingContext += `\nIncorrect behavior: ${neg.incorrectIncidentDescription}`;
            }
            trainingContext += `\nWhy this was WRONG: ${neg.whyItWasWrong}`;
            trainingContext += `\nLesson: ${neg.lesson}\n`;
          }
        }
      }
      console.log(`📚 Loaded ${examples.length} training examples for few-shot learning`);
    } catch (err) {
      console.log(`⚠️  Could not load training examples: ${err.message}`);
    }

    // Add image detection context if release notes were uploaded as PDF
    let imageContext = "";
    const pdfImageData = req.session.pdfImageData;
    if (pdfImageData && pdfImageData.imageCount > 0) {
      imageContext = `\n\nIMPORTANT — IMAGE/SCREENSHOT DETECTION:
This release notes PDF contains ${pdfImageData.imageCount} images/screenshots${pdfImageData.totalPages ? ` across ${pdfImageData.totalPages} pages` : ''}.
The following feature sections appear to contain UI screenshots in the release notes PDF, suggesting these features may have visual UI changes:
${pdfImageData.sectionsWithImages.map(s => `- ${s}`).join("\n")}

For articles affected by these features, consider setting "screenshotUpdateNeeded": true. Treat these as hints based on image proximity in the PDF — the per-article analysis should make the final determination based on actual article content.`;
      console.log(`📸 Including image detection context: ${pdfImageData.imageCount} images in ${pdfImageData.sectionsWithImages.length} sections`);
    }

    // Build the intelligent system prompt with training examples
    const systemPrompt = `You are a Help Center content strategist for Hi Marley's Zendesk Help Center. Hi Marley is an insurance communication platform.

Given release notes, analyze what features are being added/changed and what documentation needs updates.
${productContextForAnalysis}
HI MARLEY ARTICLE CATEGORIES — match features to the correct category only:
- OPERATOR/ADJUSTER UI: Inbox, Cases, Messaging, Quick Filters, Tags, Templates, Address Case, Personal Settings, Auto Replies → affects only operator-facing guides. NEVER affects API docs, webhooks, or integration setup articles. NOTE: "Managing Your Personal Settings" and "Auto Replies" articles are OPERATOR/ADJUSTER UI — they document personal settings (away status, profile dropdown) and auto-reply behavior. Flag them for any operator-facing UI change to those areas.
- ADMIN/ORG SETTINGS: Organization settings, Feature flags, LOB configuration, Auto-Close → affects only admin settings articles. NEVER affects the Inbox article or operator workflow guides.
  ADMIN SETTINGS SUBSECTIONS: Admin Settings is divided into subsections (Notifications, Security, Branding, Integrations, etc.). When recommending an existing article to update, match it to ONLY the specific subsection the feature belongs to — e.g. a Security/OAuth feature maps to the Security article only, NOT the Notifications article. Do not cross-match subsections.
- POLICYHOLDER EXPERIENCE: Opt-in/opt-out keywords, Welcome messages, Texting consent → affects only policyholder-facing guides and opt-in workflow articles.
- INTEGRATIONS (ClaimCenter, Mitchell, Salesforce, Guidewire, etc.): ONLY affects the specific integration's own setup or config article. A change to inbox UI does NOT affect any integration article.
- API/WEBHOOKS/DEVELOPER: ONLY affects API reference or webhook documentation. Operator or admin UI changes do NOT affect these.

IMPORTANT RULES:
1. Be SELECTIVE — only recommend articles that are ACTUALLY affected by each feature. Do NOT list every article for every feature.
2. Match features to articles in the same product category (see above). A notification badge change → Inbox article only, not webhooks. An opt-in keyword change → opt-in/opt-out article only, not API docs.
3. For each recommended article, decide: should an existing article be UPDATED, or should a NEW article be CREATED?
4. Be SPECIFIC about what sections of the article need changing and why.
5. Generate search queries that will find the RIGHT article without flooding results with false positives — see strict rules below.
6. BUG FIXES — include in featureChanges, but only recommend an article update if the fix changes behavior that was previously documented as working correctly. Pure UI display bugs, dropdown glitches, or back-end data bugs typically do not need documentation changes. Only flag a bug fix if it changes a user-facing workflow described in the Help Center.
7. USE AVAILABILITY SCOPE — each feature may include "Available to:" (e.g., "System Admins only", "All carriers", "SSO-enabled organizations using the Public API"). Use this to narrow down affected article categories: admin-only features affect admin articles; API/SSO/developer features affect developer docs; all-carriers features affect general operator guides.
8. NEW UI SECTIONS — if a release note mentions a new menu path, tab, or settings section (e.g., "Admin Settings → Security", "a new section within the Organization tab") that sounds like it hasn't existed before, treat that as a CREATE NEW article recommendation. Do not assume an article exists just because it's in a familiar area. When in doubt, recommend creating a new article for any newly-named section.
9. API FIELD ADDITIONS — if a release note for a Contact or Case field includes phrases like "set and retrieved via API", "supported via API", "fully supported via API", "available via API", or "returned in API responses", that is the explicit signal to flag API and webhook documentation. Generate search queries targeting the relevant resource and event (e.g., "contact updated", "contact API", "event ID contact" for a Contact field; "case API", "case updated" for a Case field). The correct payload field name for Contact Prefix is "contactPrefix" (not "prefix"). For other API changes (non-Contact/Case), flag all articles that document the affected API action (create, update, get, list) and generate queries targeting the specific resource and action.
10. UI ELEMENT CHANGES — if a release note describes a change to a named UI element (e.g., "Personal Settings Dropdown", "profile avatar", "a new button", "sidebar panel", "modal dialog", "toggle"), set screenshotUpdateNeeded: true for ANY article recommendation that documents that area of the UI. A named UI element change is a strong signal that the article's screenshots are outdated.
${trainingContext}

SEARCH QUERY RULES — follow these exactly:
- Use 1–2 queries per major feature (Features and Feature Enhancements). Bug fixes only get a query if the fix changes a documented workflow.
- Scale total queries to the release size: up to 5 features → max 10 queries; 6–10 features → max 14 queries; 11+ features → max 18 queries.
- Each query must be 1-3 words ONLY — never a full phrase or sentence
- Each query must be specific to a SINGLE feature — one query per feature concept
- FORBIDDEN as standalone queries (too generic, match hundreds of articles): "notification", "settings", "update", "case", "message", "admin", "operator", "integration"
- ALLOWED: the actual feature name or UI element (e.g., "address case", "away status", "feature audit log", "contact prefix", "opt-in oui", "OAuth API")
- DO NOT generate queries that would search integration, API, or partner docs for a webapp UI change. EXCEPTION: if the release notes include phrases like "set and retrieved via API", "supported via API", "fully supported via API", "available via API", or "returned in API responses" for a Contact or Case field, ALSO generate "contact updated" and "contact API" queries — the explicit API language in the release notes is the signal. For all other webapp UI changes that do not contain this language, only include API/webhook queries if the release EXPLICITLY states those are changing.
- If in doubt, use FEWER queries. 5 precise queries are better than 10 broad ones.

Return ONLY a valid JSON object (no markdown, no code blocks). IMPORTANT: If any field contains quotes or JSON examples, escape them with backslashes (e.g., \"value\").

Return with exactly these fields:
{
  "featureChanges": ["Section Header: Feature Name", "Another Feature"],
  "recommendedArticles": [
    {
      "title": "Exact or likely article title",
      "url": "https://himarley.zendesk.com/hc/en-us/articles/... (include ONLY if you are certain of the URL from training examples — omit otherwise)",
      "action": "update_existing",
      "reason": "Specific explanation of what content needs to change and why",
      "sectionToUpdate": ["Section 1", "Section 2 if the feature spans multiple parts of the article — list all affected sections"],
      "relatedFeatures": ["Section Header: Feature Name"],
      "searchQueries": ["query 1", "query 2"],
      "screenshotUpdateNeeded": false
    },
    {
      "title": "Suggested title for new article",
      "action": "create_new",
      "reason": "Why a new article is needed and what it should cover",
      "suggestedPlacement": "Help Center category > section path",
      "relatedFeatures": ["Another Feature"],
      "searchQueries": ["query for new article"]
    }
  ],
  "searchQueries": ["address case", "away status", "feature audit log"]
}

IMPORTANT NOTES ON featureChanges and relatedFeatures:
- In "featureChanges", use the FULL release notes section title. If the feature appears under a parent section header (e.g., "Focus on What Needs to be Addressed"), include it: "Focus on What Needs to be Addressed: Address Case Now Generally Available (GA)". If there is no parent header, use the feature name as-is.
- In each recommendedArticle's "relatedFeatures", use the EXACT same strings you used in "featureChanges" — they must match character-for-character so the system can link them.
- In each recommendedArticle's "searchQueries", list the 1-3 word search queries used to find that specific article (a subset of the top-level "searchQueries" list).`;

    // imageContext is per-scan (varies when PDF has screenshots), so it goes in the user message
    // to keep the system prompt static and cacheable across repeated scans
    const userContent = imageContext
      ? `${imageContext.trimStart()}\n\nAnalyze this release and identify what Help Center articles need updating:\n\n${releaseNotes}`
      : `Analyze this release and identify what Help Center articles need updating:\n\n${releaseNotes}`;

    // Finds the release's features and the search queries every later step depends on.
    // One call per scan, so it runs on the stronger model by default (RELEASE_IMPACT_MODEL).
    const impactModel = modelFromEnv("RELEASE_IMPACT_MODEL", "gpt-5.5");
    const openaiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: impactModel,
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: userContent,
          },
        ],
        ...modelRequestSettings(impactModel, { temperature: 0.4, maxTokens: 4000, effort: process.env.RELEASE_IMPACT_EFFORT || "medium" }),
      }),
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.json();
      throw new Error(`OpenAI API error: ${error.error?.message || "Unknown error"}`);
    }

    const data = await openaiResponse.json();
    const cachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    if (cachedTokens > 0) {
      console.log(`   💾 Cache hit: ${cachedTokens} prompt tokens served from cache`);
    }
    let analysisText = data.choices[0].message.content.trim();

    // Remove markdown code block formatting if present
    analysisText = analysisText.replace(/^```json\n?/, "").replace(/\n?```$/, "");

    // Parse JSON response
    let analysis;
    try {
      analysis = JSON.parse(analysisText);
    } catch (parseErr) {
      console.error("Failed to parse OpenAI response:", analysisText);
      throw new Error("Failed to parse release impact analysis from OpenAI");
    }

    // Validate response structure
    // Support both field names for backwards compatibility
    if (analysis.featureChanges && !analysis.affectedFeatures) {
      analysis.affectedFeatures = analysis.featureChanges;
    }
    if (!analysis.affectedFeatures || !Array.isArray(analysis.affectedFeatures)) {
      throw new Error("Invalid response: affectedFeatures must be an array");
    }
    if (!analysis.recommendedArticles || !Array.isArray(analysis.recommendedArticles)) {
      throw new Error("Invalid response: recommendedArticles must be an array");
    }
    if (!analysis.searchQueries || !Array.isArray(analysis.searchQueries)) {
      throw new Error("Invalid response: searchQueries must be an array");
    }

    // Normalize recommendedArticles to ensure they have title and reason
    const normalizedArticles = analysis.recommendedArticles.map((article) => {
      if (typeof article === "string") {
        return { title: article, reason: "" };
      }
      return article;
    });

    // Store analysis in session
    req.session.releaseImpactAnalysis = {
      affectedFeatures: analysis.affectedFeatures,
      recommendedArticles: normalizedArticles,
      searchQueries: analysis.searchQueries,
      analyzedAt: new Date().toISOString(),
    };

    console.log(`✅ Release impact analyzed:`);
    console.log(`   Affected features: ${analysis.affectedFeatures.length}`);
    console.log(`   Recommended articles: ${normalizedArticles.length}`);
    console.log(`   Search queries: ${analysis.searchQueries.length}`);

    res.json({
      success: true,
      affectedFeatures: analysis.affectedFeatures,
      recommendedArticles: normalizedArticles,
      searchQueries: analysis.searchQueries,
      tokens: data.usage.total_tokens,
    });
  } catch (err) {
    console.error("Release impact analysis error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/release-notes/export-analysis-pdf
 * Generate a downloadable PDF of the Release Impact Analysis
 */
router.get("/export-analysis-pdf", requireAuth, (req, res) => {
  try {
    const analysis = req.session.releaseImpactAnalysis;
    const version = req.session.releaseVersion || "Unknown";
    const pdfImageData = req.session.pdfImageData || null;

    if (!analysis) {
      return res.status(400).json({
        success: false,
        error: "No analysis available. Please run an analysis first.",
      });
    }

    const doc = new PDFDocument({ margin: 50, size: "LETTER" });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Release_Impact_Analysis_v${version.replace(/[^a-zA-Z0-9.-]/g, "_")}.pdf"`
    );

    doc.pipe(res);

    // ─── Title ───
    doc
      .fontSize(22)
      .font("Helvetica-Bold")
      .text("Release Impact Analysis", { align: "center" });
    doc.moveDown(0.3);
    doc
      .fontSize(13)
      .font("Helvetica")
      .fillColor("#555555")
      .text(`Version ${version}  •  Generated ${new Date().toLocaleDateString()}`, {
        align: "center",
      });
    doc.moveDown(0.5);
    doc
      .strokeColor("#cccccc")
      .lineWidth(1)
      .moveTo(50, doc.y)
      .lineTo(562, doc.y)
      .stroke();
    doc.moveDown(1);
    doc.fillColor("#000000");

    // ─── Affected Features ───
    if (analysis.affectedFeatures && analysis.affectedFeatures.length > 0) {
      doc.fontSize(15).font("Helvetica-Bold").text("Feature Changes from This Release");
      doc.moveDown(0.4);
      for (const feature of analysis.affectedFeatures) {
        doc.fontSize(11).font("Helvetica").text(`•  ${feature}`, { indent: 15 });
        doc.moveDown(0.15);
      }
      doc.moveDown(0.6);
    }

    // ─── Recommended Articles ───
    if (analysis.recommendedArticles && analysis.recommendedArticles.length > 0) {
      doc.fontSize(15).font("Helvetica-Bold").text("Recommended Articles to Review");
      doc.moveDown(0.5);

      for (let i = 0; i < analysis.recommendedArticles.length; i++) {
        const article = analysis.recommendedArticles[i];
        const title = typeof article === "string" ? article : article.title;
        const reason = typeof article === "string" ? "" : article.reason || "";
        const action = typeof article === "object" ? article.action : null;
        const sectionToUpdateRaw = typeof article === "object" ? article.sectionToUpdate : null;
        const sectionToUpdate = Array.isArray(sectionToUpdateRaw) ? sectionToUpdateRaw.join(' · ') : sectionToUpdateRaw;
        const suggestedPlacement = typeof article === "object" ? article.suggestedPlacement : null;
        const screenshotNeeded = typeof article === "object" ? article.screenshotUpdateNeeded : false;

        // Check if we need a new page (leave room for at least the article block)
        if (doc.y > 650) {
          doc.addPage();
        }

        // Action badge
        const actionLabel = action === "create_new" ? "CREATE NEW" : "UPDATE EXISTING";
        const actionColor = action === "create_new" ? "#2563eb" : "#059669";

        doc
          .fontSize(9)
          .font("Helvetica-Bold")
          .fillColor(actionColor)
          .text(actionLabel, { continued: false });

        // Title
        const articleUrl = typeof article === "object" ? (article.url || null) : null;
        doc
          .fontSize(12)
          .font("Helvetica-Bold")
          .fillColor(articleUrl ? "#1a56db" : "#000000")
          .text(`${i + 1}. ${title}`, { link: articleUrl || null, underline: !!articleUrl });
        doc.fillColor("#000000");

        // URL on its own line if available
        if (articleUrl) {
          doc.moveDown(0.1);
          doc.fontSize(9).font("Helvetica").fillColor("#555555")
            .text(articleUrl, { link: articleUrl, underline: true, width: 462 });
          doc.fillColor("#000000");
        }

        // Reason
        if (reason) {
          doc.moveDown(0.2);
          doc.fontSize(10).font("Helvetica").fillColor("#333333").text(reason, { indent: 15 });
        }

        // Section to update
        if (sectionToUpdate) {
          doc.moveDown(0.15);
          doc
            .fontSize(10)
            .font("Helvetica-Oblique")
            .fillColor("#666666")
            .text(`Section: ${sectionToUpdate}`, { indent: 15 });
        }

        // Suggested placement (for new articles)
        if (suggestedPlacement) {
          doc.moveDown(0.15);
          doc
            .fontSize(10)
            .font("Helvetica-Oblique")
            .fillColor("#666666")
            .text(`Suggested placement: ${suggestedPlacement}`, { indent: 15 });
        }

        // Screenshot flag
        if (screenshotNeeded) {
          doc.moveDown(0.15);
          doc
            .fontSize(10)
            .font("Helvetica-Bold")
            .fillColor("#b45309")
            .text("[!] Screenshots may need updating", { indent: 15 });
        }

        doc.fillColor("#000000");
        doc.moveDown(0.6);

        // Light divider between articles
        if (i < analysis.recommendedArticles.length - 1) {
          doc
            .strokeColor("#e5e5e5")
            .lineWidth(0.5)
            .moveTo(65, doc.y)
            .lineTo(547, doc.y)
            .stroke();
          doc.moveDown(0.5);
        }
      }
    }

    // ─── Search Queries ───
    if (analysis.searchQueries && analysis.searchQueries.length > 0) {
      doc.moveDown(0.5);
      if (doc.y > 680) doc.addPage();
      doc.fontSize(15).font("Helvetica-Bold").text("Search Queries Used");
      doc.moveDown(0.4);
      doc
        .fontSize(10)
        .font("Helvetica")
        .fillColor("#555555")
        .text(analysis.searchQueries.join("  •  "));
      doc.fillColor("#000000");
    }

    // ─── Footer ───
    doc.moveDown(1.5);
    doc
      .strokeColor("#cccccc")
      .lineWidth(1)
      .moveTo(50, doc.y)
      .lineTo(562, doc.y)
      .stroke();
    doc.moveDown(0.5);
    doc
      .fontSize(9)
      .font("Helvetica")
      .fillColor("#999999")
      .text("Generated by Auto Doc Pilot  •  AI-assisted analysis — review recommendations before acting", {
        align: "center",
      });

    doc.end();
  } catch (err) {
    console.error("Error generating analysis PDF:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
});

// ════════════════════════════════════════════════════════════════════════════
// SCREENSHOT-ENRICHED RELEASE NOTES → ZENDESK DRAFT
// Extracts screenshots from the uploaded enablement deck, matches them to the
// customer-facing features in the release-notes analysis (source of truth),
// and assembles a draft Help Center article with the screenshots embedded.
// ════════════════════════════════════════════════════════════════════════════

const SCREENSHOTS_ROOT = path.join(process.cwd(), "output", "release-screenshots");

// Words that carry no matching signal between a feature name and a deck slide.
const MATCH_STOPWORDS = new Set([
  "the", "a", "an", "for", "to", "of", "in", "on", "and", "or", "now", "new",
  "as", "is", "are", "with", "available", "generally", "ga", "beta", "alpha",
  "release", "feature", "features", "setting", "settings", "from", "one", "add",
  "added", "improvement", "improvements", "enhancement", "enhancements", "your",
  "you", "this", "that", "all", "can", "will", "be", "by", "at", "it", "its",
  "internal", "marley", "hi", "data", "classification", "overview", "update",
  "updates", "more", "when", "how", "works", "what", "whats", "benefits",
]);

/** Tokenize a string into significant lowercase words for matching. */
function significantWords(str) {
  return new Set(
    String(str || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !MATCH_STOPWORDS.has(w))
  );
}

/** Overlap score between a feature's words and a deck page's words. */
function matchScore(featureWords, pageWords) {
  let score = 0;
  for (const w of featureWords) if (pageWords.has(w)) score++;
  return score;
}

/**
 * Pull a concise, customer-appropriate description from a slide's text.
 * Prefers the "What's New" segment; falls back to the leading text after the heading.
 */
function extractDeckDescription(pageText, pageHeading) {
  let text = String(pageText || "")
    .replace(/^\s*\d+\s*\|\s*©?\s*Hi Marley.*?Internal\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  const whatsNew = text.match(/What['’]?s New[:\s]+(.*?)(?:\b(?:Key\s+)?Benefits\b|\bHow It Works\b|\bAvailable\s+[Tt]o\b|$)/i);
  let desc = whatsNew && whatsNew[1] ? whatsNew[1].trim() : "";

  if (!desc) {
    // Strip the heading from the front, then take the first chunk of prose.
    if (pageHeading && text.toLowerCase().startsWith(pageHeading.toLowerCase())) {
      text = text.slice(pageHeading.length).trim();
    }
    desc = text;
  }
  if (desc.length > 420) desc = desc.slice(0, 420).replace(/\s+\S*$/, "") + "…";
  return desc.trim();
}

// Trailing internal markers that leak into deck slides (Jira keys, version/GA
// tags, demo/collab notes). Items starting with these are dropped from output.
const DECK_NOISE_RE = /^(?:HMB\b|HMB\s*-|\d\.\d|demo\b|general availability\b|closed beta\b|in collab|impact$)/i;

/** Split a "Benefits"/"How It Works" blob into list items (bullets or sentences). */
function splitDeckItems(s) {
  if (!s) return [];
  let items;
  if (s.includes("•")) {
    items = s.split("•");
  } else {
    // Split on sentence boundaries (period followed by a capital letter).
    items = s.split(/(?<=\.)\s+(?=[A-Z0-9])/);
  }
  return items
    .map((x) => x.trim().replace(/^[:•\-\s]+/, "").trim())
    // Strip trailing internal markers from within an item (e.g. "...claim. Demo 2.86").
    .map((x) => x.replace(/\s+(?:Demo|Impact|HMB\s*-?\s*\d+|2\.\d+(?:\s+GA)?|General Availability|Closed Beta).*$/i, "").trim())
    .filter((x) => x.length > 3 && !DECK_NOISE_RE.test(x))
    .slice(0, 8)
    .map((x) => (x.length > 320 ? x.slice(0, 320).replace(/\s+\S*$/, "") + "…" : x));
}

/**
 * Parse a deck slide's text into the Hi Marley release-notes content blocks:
 * { availableTo, whatsNew, benefits[], howItWorks[] }.
 * The deck slides already use these exact labels.
 */
function parseDeckSlide(pageText, pageHeading) {
  let text = String(pageText || "")
    .replace(/^\s*\d+\s*\|\s*©?\s*Hi Marley.*?Internal\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (pageHeading && text.toLowerCase().startsWith(pageHeading.toLowerCase())) {
    text = text.slice(pageHeading.length).trim();
  }

  const labels = [
    { key: "availableTo", re: /Available\s+[Tt]o\s*:?/ },
    { key: "whatsNew", re: /What['’]?s New\s*:?/i },
    { key: "benefits", re: /(?:Key\s+)?Benefits\s*:?/i },
    { key: "howItWorks", re: /How It Works\s*:?/i },
  ];
  const found = [];
  for (const l of labels) {
    const m = text.match(l.re);
    if (m) found.push({ key: l.key, start: m.index, end: m.index + m[0].length });
  }
  found.sort((a, b) => a.start - b.start);

  const out = { availableTo: "", whatsNew: "", benefits: [], howItWorks: [] };
  for (let i = 0; i < found.length; i++) {
    const seg = found[i];
    const segEnd = i + 1 < found.length ? found[i + 1].start : text.length;
    const content = text.slice(seg.end, segEnd).trim().replace(/^[:•\-\s]+/, "").trim();
    if (seg.key === "benefits" || seg.key === "howItWorks") {
      out[seg.key] = splitDeckItems(content);
    } else {
      let v = content;
      if (v.length > 600) v = v.slice(0, 600).replace(/\s+\S*$/, "") + "…";
      out[seg.key] = v;
    }
  }
  // No labels at all → treat leading text as What's New.
  if (!out.whatsNew && found.length === 0) {
    out.whatsNew = extractDeckDescription(pageText, pageHeading);
  }
  return out;
}

/**
 * GET /api/release-notes/zendesk-sections
 * Live Help Center section list for the target-section dropdown.
 */
router.get("/zendesk-sections", requireAuth, async (req, res) => {
  try {
    const sections = await fetchSections("en-us");
    sections.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    res.json({ success: true, sections });
  } catch (err) {
    console.error("Failed to fetch Zendesk sections:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/release-notes/zendesk-write-status
 * Verifies the token can access Guide permission groups, which is required for
 * creating article drafts and is a useful early signal for article write access.
 */
router.get("/zendesk-write-status", requireAuth, async (req, res) => {
  try {
    const token = process.env.ZENDESK_OAUTH_ACCESS_TOKEN;
    const subdomain = process.env.ZENDESK_SUBDOMAIN || "himarley";
    const check = await fetch(`https://${subdomain}.zendesk.com/api/v2/guide/permission_groups.json`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!check.ok) {
      return res.json({
        success: true,
        canWrite: false,
        error: "Zendesk accepted this token for Help Center reads but not Guide write permissions. Re-authorize the app with an OAuth token that has write scope and a Guide role allowed to edit these articles.",
      });
    }
    res.json({ success: true, canWrite: true });
  } catch (err) {
    res.json({ success: true, canWrite: false, error: `Could not verify Zendesk write access: ${err.message}` });
  }
});

/**
 * GET /api/release-notes/screenshot/:version/:file
 * Serve an extracted screenshot PNG for the preview UI.
 */
router.get("/screenshot/:version/:file", requireAuth, (req, res) => {
  try {
    const version = String(req.params.version).replace(/[^a-zA-Z0-9._-]/g, "_");
    const file = path.basename(String(req.params.file)); // prevent traversal
    if (!file.toLowerCase().endsWith(".png")) {
      return res.status(400).end();
    }
    const filePath = path.join(SCREENSHOTS_ROOT, version, file);
    if (!filePath.startsWith(SCREENSHOTS_ROOT) || !fs.existsSync(filePath)) {
      return res.status(404).end();
    }
    res.type("image/png");
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.status(500).end();
  }
});

/**
 * POST /api/release-notes/build-screenshot-doc
 * Match customer-facing features (from the release analysis) to deck screenshots
 * and assemble a per-feature preview. NO Zendesk write happens here.
 */
router.post("/build-screenshot-doc", requireAuth, async (req, res) => {
  try {
    const analysis = req.session.releaseImpactAnalysis;
    const screenshots = req.session.pdfScreenshots || [];
    const version = req.session.pdfScreenshotVersion || req.session.releaseVersion || "release";

    if (!analysis || !Array.isArray(analysis.affectedFeatures) || analysis.affectedFeatures.length === 0) {
      return res.status(400).json({
        success: false,
        error: "No release analysis found. Run the release-notes analysis first.",
      });
    }
    if (screenshots.length === 0) {
      return res.status(400).json({
        success: false,
        error: "No screenshots were extracted. Upload the release deck as a PDF first.",
      });
    }

    // Compact, per-page view of the deck for matching (group screenshots by page).
    const pagesMap = new Map();
    for (const s of screenshots) {
      if (!pagesMap.has(s.page)) {
        pagesMap.set(s.page, {
          page: s.page,
          heading: s.pageHeading,
          snippet: (s.pageText || "").slice(0, 500),
          shotCount: 0,
        });
      }
      pagesMap.get(s.page).shotCount++;
    }
    const deckPages = [...pagesMap.values()].sort((a, b) => a.page - b.page);

    // ── Deterministic matching (no AI dependency) ────────────────────────────
    // The release-notes features are the source of truth. Each deck page (slide)
    // is assigned to the feature it best matches, by significant-word overlap
    // against the slide's heading + leading text. Pages whose best score is below
    // threshold are internal-only (marketing, timeline, demos) and are dropped.
    const featureWordSets = analysis.affectedFeatures.map((f) => significantWords(f));
    const MATCH_THRESHOLD = 2; // require ≥2 shared significant words

    // pageToFeature[page] = index of best-matching feature (or -1)
    const pageToFeature = new Map();
    for (const p of deckPages) {
      const pageWords = significantWords(`${p.heading} ${p.snippet}`);
      let bestIdx = -1;
      let bestScore = 0;
      featureWordSets.forEach((fw, idx) => {
        const score = matchScore(fw, pageWords);
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      });
      pageToFeature.set(p.page, bestScore >= MATCH_THRESHOLD ? bestIdx : -1);
    }

    // Build one section per source-of-truth feature, in release order.
    // Screenshot-bearing pages assigned to that feature also supply its description.
    const shotMetaByPage = new Map();
    for (const s of screenshots) {
      if (!shotMetaByPage.has(s.page)) shotMetaByPage.set(s.page, s);
    }

    const aiSections = analysis.affectedFeatures.map((feature, idx) => {
      const matchedPages = deckPages
        .filter((p) => pageToFeature.get(p.page) === idx)
        .map((p) => p.page)
        .sort((a, b) => a - b);
      // Structured content (Available to / What's New / Benefits / How It Works)
      // from the first matched slide — mirrors the real release-notes format.
      let content = { availableTo: "", whatsNew: "", benefits: [], howItWorks: [] };
      for (const pg of matchedPages) {
        const meta = shotMetaByPage.get(pg);
        if (meta) {
          content = parseDeckSlide(meta.pageText, meta.pageHeading);
          if (content.whatsNew || content.benefits.length || content.howItWorks.length) break;
        }
      }
      return { feature, description: content.whatsNew, content, pages: matchedPages };
    });

    // Attach concrete screenshots (by page) to each matched feature.
    const shotsByPage = new Map();
    for (const s of screenshots) {
      if (!shotsByPage.has(s.page)) shotsByPage.set(s.page, []);
      shotsByPage.get(s.page).push(s);
    }

    const sections = aiSections.map((sec) => {
      const pages = Array.isArray(sec.pages) ? sec.pages : [];
      const shots = [];
      for (const pg of pages) {
        for (const s of shotsByPage.get(Number(pg)) || []) {
          shots.push({
            file: s.file,
            page: s.page,
            width: s.width,
            height: s.height,
            url: `/api/release-notes/screenshot/${encodeURIComponent(version)}/${encodeURIComponent(s.file)}`,
          });
        }
      }
      return {
        feature: sec.feature,
        description: sec.description || "",
        content: sec.content || { availableTo: "", whatsNew: "", benefits: [], howItWorks: [] },
        screenshots: shots,
      };
    });

    const matchedShots = sections.reduce((n, s) => n + s.screenshots.length, 0);
    console.log(`📸 Built screenshot doc: ${sections.length} feature section(s), ${matchedShots} screenshot(s) matched of ${screenshots.length} extracted`);

    res.json({
      success: true,
      version,
      title: `Release ${req.session.releaseVersion || version} — What's New`,
      sections,
      stats: { extracted: screenshots.length, matched: matchedShots, features: sections.length },
    });
  } catch (err) {
    console.error("build-screenshot-doc error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/create-screenshot-draft
 * Create a DRAFT Help Center article formatted to match Hi Marley's published
 * release notes (dates header, "Release contents:" ToC with anchors, per-feature
 * Available to / What's New / Benefits / How It Works blocks, embedded screenshots).
 * Body: { sectionId, title, sections: [{ feature, description, content, screenshots:[{file,page,width,height}] }] }
 */
router.post("/create-screenshot-draft", requireAuth, async (req, res) => {
  try {
    const { sectionId, title, sections } = req.body;
    const version = req.session.pdfScreenshotVersion || "release";
    const screenshots = req.session.pdfScreenshots || [];

    if (!sectionId) return res.status(400).json({ success: false, error: "sectionId is required" });
    if (!title || !title.trim()) return res.status(400).json({ success: false, error: "title is required" });
    if (!Array.isArray(sections) || sections.length === 0) {
      return res.status(400).json({ success: false, error: "sections must be a non-empty array" });
    }

    const escapeHtml = (str) =>
      String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");

    // Try to pull the release date(s) from the deck text (slide 1 carries them).
    const allDeckText = screenshots.map((s) => s.pageText || "").join(" ");
    const relDateMatch = allDeckText.match(/Release Date:\s*([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
    const ttMatch = allDeckText.match(/Train the Trainer:\s*([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
    const prodDate = relDateMatch ? relDateMatch[1] : "[add production date]";
    const uatDate = ttMatch ? ttMatch[1] : "[add UAT date]";

    const anchorFor = (idx) => `h_rn_feat_${idx}`;

    // 1) Create the draft article (inline images need an article id first).
    const article = await createArticle({
      sectionId,
      title: title.trim(),
      body: "<p>Generating…</p>",
      draft: true,
    });

    // 2) Build the body. Header + table of contents first.
    const head = [];
    head.push(`<p><strong>Released to UAT</strong>: ${escapeHtml(uatDate)}</p>`);
    head.push(`<p><strong>Released to Production</strong>: ${escapeHtml(prodDate)}, after business hours</p>`);
    head.push(`<h2 id="h_rn_contents">Release contents:</h2>`);
    head.push("<ul>");
    sections.forEach((sec, idx) => {
      head.push(`<li><a href="#${anchorFor(idx)}">${escapeHtml(sec.feature)}</a></li>`);
    });
    head.push("</ul>");
    head.push(`<h1>New Features &amp; Enhancements</h1>`);

    // 3) Per-feature blocks (uploading screenshots inline as we go).
    let uploaded = 0;
    const bodyParts = [...head];

    for (let idx = 0; idx < sections.length; idx++) {
      const sec = sections[idx];
      const content = sec.content || {};
      const availableTo = (content.availableTo || "").trim() || "All customers";
      const whatsNew = (content.whatsNew || sec.description || "").trim();
      const benefits = Array.isArray(content.benefits) ? content.benefits : [];
      const howItWorks = Array.isArray(content.howItWorks) ? content.howItWorks : [];

      if (idx > 0) bodyParts.push("<hr>");
      bodyParts.push(`<h3 id="${anchorFor(idx)}">${escapeHtml(sec.feature)}</h3>`);
      bodyParts.push(`<p><strong>Available to:</strong> ${escapeHtml(availableTo)}</p>`);
      if (whatsNew) {
        bodyParts.push(`<p><strong>What's New</strong><br>${escapeHtml(whatsNew)}</p>`);
      }

      // Screenshots as Zendesk figures, right after What's New.
      for (const shot of sec.screenshots || []) {
        const file = path.basename(String(shot.file || ""));
        const filePath = path.join(SCREENSHOTS_ROOT, version, file);
        if (!file || !fs.existsSync(filePath)) {
          console.warn(`Skipping missing screenshot: ${file}`);
          continue;
        }
        try {
          const buffer = fs.readFileSync(filePath);
          const { content_url } = await uploadInlineArticleImage(article.id, buffer, file);
          const w = Number(shot.width) || null;
          const h = Number(shot.height) || null;
          const dims = w && h ? ` width="${w}" height="${h}" style="aspect-ratio: ${w}/${h};"` : "";
          bodyParts.push(
            `<figure class="wysiwyg-image"><img src="${content_url}" alt="${escapeHtml(sec.feature)} screenshot"${dims}></figure>`
          );
          uploaded++;
        } catch (upErr) {
          console.error(`Failed to upload ${file}:`, upErr.message);
        }
      }

      if (benefits.length) {
        bodyParts.push(`<p><strong>Benefits</strong></p>`);
        bodyParts.push("<ul>");
        for (const b of benefits) bodyParts.push(`<li>${escapeHtml(b)}</li>`);
        bodyParts.push("</ul>");
      }
      if (howItWorks.length) {
        bodyParts.push(`<h4><strong>How It Works</strong></h4>`);
        for (const step of howItWorks) bodyParts.push(`<p>${escapeHtml(step)}</p>`);
      }
    }

    // 4) Update the draft body with the assembled HTML.
    const body = bodyParts.join("\n");
    await updateArticleBody(article.id, body, "en-us");

    const brand = getCurrentBrand();
    const subdomain = process.env.ZENDESK_SUBDOMAIN || "himarley";
    const editUrl = `https://${subdomain}.zendesk.com/knowledge/articles/${article.id}?brand_id=${brand.id}`;

    console.log(`✅ Draft article ${article.id} created with ${uploaded} embedded screenshot(s) [${brand.name}]`);

    res.json({
      success: true,
      articleId: article.id,
      uploadedImages: uploaded,
      draft: true,
      brand: brand.name,
      editUrl,
      htmlUrl: article.html_url || null,
    });
  } catch (err) {
    console.error("create-screenshot-draft error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/apply-existing-update
 * Applies a recommended update directly to the existing article's live translation.
 */
router.post("/apply-existing-update", requireLocalAdmin, async (req, res) => {
  try {
    const { articleId, specificImpact, proposedCopy, screenshotsToUpdate, releaseTitle } = req.body || {};
    if (!articleId) return res.status(400).json({ success: false, error: "articleId is required" });
    if (!Array.isArray(proposedCopy) || proposedCopy.length === 0) {
      return res.status(400).json({ success: false, error: "This recommendation has no proposed edits to draft." });
    }
    const releaseNotes = req.session?.releaseNotes;
    if (!releaseNotes) return res.status(400).json({ success: false, error: "No release notes are available for this session." });

    const original = await fetchArticle(articleId);
    if (!hasTraceableChangeEvidence({ proposedCopy }, htmlToText(original.body || ""), releaseNotes)) {
      return res.status(400).json({ success: false, error: "Safety check stopped the update because its article and release-note evidence could not be verified." });
    }
    const profile = loadArticleWriterProfile();
    const sectionChanges = [];
    const body = await reviseArticleSections({
      originalHtml: original.body || "",
      proposedCopy,
      releaseNotes,
      profile,
      articleTitle: original.title,
      changeLog: sectionChanges,
    });
    saveArticleBackup(original);
    // Do not overwrite a colleague's edit that happened while the AI prepared
    // the revision. Zendesk does not provide a compare-and-swap update here, so
    // re-fetch immediately before publishing and compare the source body.
    const current = await fetchArticle(original.id);
    if (bodyHash(current.body) !== bodyHash(original.body)) {
      return res.status(409).json({ success: false, error: "This article changed while the update was being prepared. Review the latest version and run the recommendation again." });
    }
    await updateArticleBody(original.id, body, "en-us");
    const published = await fetchArticle(original.id);
    // Zendesk can normalize benign HTML on save, so validate preservation rather
    // than comparing byte-for-byte markup after publishing.
    assertRevisionPreservesStructure(original.body || "", published.body || "");
    const subdomain = process.env.ZENDESK_SUBDOMAIN || "himarley";
    const brand = getCurrentBrand();
    const editUrl = `https://${subdomain}.zendesk.com/knowledge/articles/${original.id}?brand_id=${brand.id}`;
    console.log(`✅ Updated published article ${original.id}`);

    // Additive: a per-article review Drop for the product manager. Publishing
    // problems are reported back but never undo or fail the article update.
    let reviewDrop = null;
    let reviewDropError = null;
    if (reviewDropsEnabled()) {
      try {
        const releaseLabel = String(releaseTitle || "").trim() || (req.session?.releaseVersion ? `Release ${req.session.releaseVersion}` : "");
        reviewDrop = await createArticleReviewDrop({
          article: original,
          originalHtml: original.body || "",
          sectionChanges,
          releaseLabel,
          editUrl,
        });
        reviewDrop.releaseLabel = releaseLabel;
        req.session.reviewDrops = { ...(req.session.reviewDrops || {}), [String(original.id)]: reviewDrop };
        console.log(`🔗 Review Drop for ${original.id}: ${reviewDrop.url}`);
      } catch (dropErr) {
        reviewDropError = dropErr.message;
        console.warn(`⚠️  Review Drop not created for ${original.id}: ${dropErr.message}`);
      }
    }
    res.json({ success: true, published: true, articleId: original.id, title: original.title, editUrl, htmlUrl: original.html_url || null, reviewDrop, reviewDropError });
  } catch (err) {
    console.error("apply-existing-update error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/review-drops-index
 * Body: { articleIds: [..], releaseTitle? }
 * Publishes (or updates) the release's master review index Drop: one row per
 * article with its live article and review Drop, plus each submitted review.
 * Rows come from this session's own records, never from the request body.
 */
router.post("/review-drops-index", requireLocalAdmin, async (req, res) => {
  try {
    const stored = req.session?.reviewDrops || {};
    const ids = Array.isArray(req.body?.articleIds) && req.body.articleIds.length
      ? req.body.articleIds.map(String)
      : Object.keys(stored);
    const drops = ids.map((id) => stored[id]).filter(Boolean);
    if (!drops.length) return res.status(404).json({ success: false, error: "No review Drops were created in this session." });
    const releaseLabel = String(req.body?.releaseTitle || "").trim() || drops.find((drop) => drop.releaseLabel)?.releaseLabel || "";
    const index = await createReviewIndexDrop({ releaseLabel, drops });
    console.log(`🔗 Review index Drop (${index.count} articles): ${index.url}`);
    res.json({ success: true, url: index.url, slug: index.slug, count: index.count, shareError: index.shareError || null });
  } catch (err) {
    console.error("review-drops-index error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/create-new-article-draft
 * Creates an unpublished draft for a recommended new Help Center article.
 */
router.post("/create-new-article-draft", requireLocalAdmin, async (req, res) => {
  try {
    const { sectionId, title, reason, suggestedPlacement, relatedFeatures } = req.body || {};
    if (!sectionId) return res.status(400).json({ success: false, error: "sectionId is required" });
    if (!title || !String(title).trim()) return res.status(400).json({ success: false, error: "title is required" });
    const releaseNotes = req.session?.releaseNotes;
    if (!releaseNotes) return res.status(400).json({ success: false, error: "No release notes are available for this session." });

    const profile = loadArticleWriterProfile();
    const draftModel = modelFromEnv("RELEASE_DRAFT_MODEL", "gpt-5.5");
    const completion = await chatCompletionWithRetry({
      model: draftModel,
      ...modelRequestSettings(draftModel, { temperature: 0.3, maxTokens: 12000, effort: process.env.RELEASE_DRAFT_EFFORT || "medium" }),
      messages: [
        { role: "system", content: `You are the Hi Marley Help Center article writer. Return only complete HTML, with no JSON and no Markdown code fence. Write accurate customer-facing Zendesk HTML. Do not include the title as an HTML heading, mention a release, or invent product behavior, UI labels, or configuration steps. ${NO_HISTORY_RULE} Follow this writer profile captured from the linked ChatGPT project:\n${JSON.stringify(profile, null, 2)}` },
        { role: "user", content: `Article title: ${title}\n\nWhy this article is needed:\n${reason || "Not supplied"}\n\nSuggested placement:\n${suggestedPlacement || "Not supplied"}\n\nRelated features:\n${Array.isArray(relatedFeatures) ? relatedFeatures.join(", ") : "Not supplied"}\n\nRelease notes:\n${releaseNotes}` },
      ],
    }, { label: `Drafting new article "${title}"`, maxTotalWaitMs: 240_000 });
    if (completion.choices?.[0]?.finish_reason === "length") throw new Error("The generated article was too long to complete. Try a narrower article scope.");
    const body = extractHtmlResponse(completion.choices?.[0]?.message?.content);
    assertSafeHtml(body, "new-article draft");
    const existing = await searchArticles(String(title).trim(), "en-us", 20);
    const normalizedTitle = normalizedHeading(title);
    const duplicate = existing.find((candidate) => normalizedHeading(candidate.title) === normalizedTitle);
    if (duplicate) {
      return res.status(409).json({ success: false, error: `A Help Center article with this title already exists: "${duplicate.title}". Review that article instead of creating a duplicate.` });
    }
    const permissionGroupId = await permissionGroupForSection(sectionId);
    const article = await createArticle({ sectionId, title: String(title).trim(), body, draft: true, permissionGroupId });
    const subdomain = process.env.ZENDESK_SUBDOMAIN || "himarley";
    const brand = getCurrentBrand();
    const editUrl = `https://${subdomain}.zendesk.com/knowledge/articles/${article.id}?brand_id=${brand.id}`;
    console.log(`✅ Created unpublished new-article draft ${article.id}`);
    res.json({ success: true, draft: true, articleId: article.id, title: article.title, editUrl, htmlUrl: article.html_url || null });
  } catch (err) {
    console.error("create-new-article-draft error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/suggest-related-links
 * Search the Zendesk Help Center for published articles that should be linked
 * inside the release notes, and return governed link suggestions (inline +
 * "Related articles" section).
 *
 * Body: { releaseNotes?: string }
 *   - If releaseNotes is omitted, falls back to the notes saved in the session.
 *   - Seeds its Help Center search with the searchQueries from a prior
 *     /analyze-impact run (req.session.releaseImpactAnalysis) when available.
 *
 * Returns: {
 *   success, inlineLinks: [...], relatedArticles: [...],
 *   candidatesSearched, queriesUsed: [...], tokens
 * }
 */
router.post("/suggest-related-links", requireAuth, async (req, res) => {
  try {
    const releaseNotes =
      (req.body && typeof req.body.releaseNotes === "string" && req.body.releaseNotes.trim())
        ? req.body.releaseNotes
        : req.session.releaseNotes;

    if (!releaseNotes || typeof releaseNotes !== "string") {
      return res.status(400).json({
        success: false,
        error: "No release notes available. Save or paste release notes first.",
      });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENAI_API_KEY in environment variables");
    }

    // Seed search queries from the prior impact analysis when present; otherwise
    // fall back to the affected-feature names. These are 1–3 word terms already
    // tuned to find the right articles without flooding results.
    const priorAnalysis = req.session.releaseImpactAnalysis || {};
    let queries = Array.isArray(priorAnalysis.searchQueries) ? [...priorAnalysis.searchQueries] : [];
    if (queries.length === 0 && Array.isArray(priorAnalysis.affectedFeatures)) {
      // Use the feature name after any "Section Header: " prefix as a coarse query.
      queries = priorAnalysis.affectedFeatures.map((f) => {
        const name = String(f).includes(":") ? String(f).split(":").pop() : String(f);
        return name.trim();
      });
    }
    // Dedupe (case-insensitive) and cap to keep Zendesk calls bounded.
    const seenQ = new Set();
    queries = queries
      .map((q) => String(q || "").trim())
      .filter((q) => {
        const k = q.toLowerCase();
        if (!q || seenQ.has(k)) return false;
        seenQ.add(k);
        return true;
      })
      .slice(0, 18);

    if (queries.length === 0) {
      return res.status(400).json({
        success: false,
        error:
          "No search queries available. Run \"Analyze Impact\" first so Auto Doc Pilot knows which features to find related articles for.",
      });
    }

    console.log(`🔗 Searching Help Center for related links across ${queries.length} queries...`);

    // Run searches, dedupe by article id, and keep only stable PUBLISHED articles
    // (governance: never suggest draft/internal articles).
    const candidatesById = new Map();
    for (const query of queries) {
      let articles = [];
      try {
        articles = await searchArticles(query);
      } catch (err) {
        console.warn(`   ⚠️  Search failed for "${query}": ${err.message}`);
        continue;
      }
      for (const a of articles) {
        if (!a || !a.id) continue;
        if (a.draft === true) continue; // published only
        if (candidatesById.has(a.id)) continue;
        const bodyText = a.body ? htmlToText(a.body) : "";
        candidatesById.set(a.id, {
          id: a.id,
          title: a.title,
          url: a.html_url,
          updated_at: a.updated_at,
          snippet: bodyText.replace(/\s+/g, " ").trim().slice(0, 300),
        });
      }
    }

    const candidates = Array.from(candidatesById.values()).slice(0, 40);

    if (candidates.length === 0) {
      req.session.releaseRelatedLinks = {
        inlineLinks: [],
        relatedArticles: [],
        analyzedAt: new Date().toISOString(),
      };
      return res.json({
        success: true,
        inlineLinks: [],
        relatedArticles: [],
        candidatesSearched: 0,
        queriesUsed: queries,
        tokens: 0,
        message: "No published Help Center articles matched the release features.",
      });
    }

    // Load editable governance rules
    let governanceText = "";
    try {
      const gov = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "config", "link-governance.json"), "utf-8")
      );
      const rules = gov.linkingRules || [];
      if (rules.length > 0) {
        governanceText = "\n\nLINK GOVERNANCE RULES — follow these EXACTLY when deciding what to link and how:\n";
        for (const rule of rules) governanceText += `- ${rule}\n`;
      }
    } catch (e) {
      // governance file missing — continue with built-in guidance only
    }

    const systemPrompt = `You are a Help Center content strategist for Hi Marley's Zendesk Help Center. Hi Marley is an insurance communication platform.

Your job: given release notes and a list of PUBLISHED Help Center articles found by searching for the release's features, decide which articles should be linked from the release notes — and where.
${governanceText}
You will receive a numbered list of candidate articles (title, URL, last-updated date, and a content snippet). Only link to articles from this candidate list — never invent a URL or title.

Produce two kinds of links:
1. inlineLinks — contextual links placed inside a specific release-note section to support a required next step ("How do I use this?" / "Where do I configure this?"). Each must name the release-note section/feature it belongs to and give descriptive anchor text.
2. relatedArticles — broader discovery links for the Zendesk "Related articles" section (adjacent features, previous release notes, setup guides). These are optional reading, not required next steps.

Be selective. It is correct to return few links. Do not link every product term. If a candidate is only weakly related, leave it out.

Return ONLY a valid JSON object (no markdown, no code fences) with exactly these fields:
{
  "inlineLinks": [
    {
      "releaseSection": "The release-note feature/section this link supports (match the wording used in the release notes)",
      "anchorText": "Descriptive anchor text, e.g. Manage your Personal Settings",
      "articleTitle": "Exact title from the candidate list",
      "url": "Exact URL from the candidate list",
      "placement": "Short note on where to place it, e.g. 'in the How It Works sentence'",
      "reason": "Why this link helps the reader take the next action"
    }
  ],
  "relatedArticles": [
    {
      "articleTitle": "Exact title from the candidate list",
      "url": "Exact URL from the candidate list",
      "reason": "Why this is useful as broader related reading"
    }
  ]
}

If nothing should be linked, return empty arrays. Never duplicate the same URL across inlineLinks and relatedArticles — if it supports a required next step, put it in inlineLinks only.`;

    const candidateList = candidates
      .map(
        (c, i) =>
          `${i + 1}. "${c.title}"\n   URL: ${c.url}\n   Last updated: ${c.updated_at || "unknown"}\n   Snippet: ${c.snippet || "(no preview)"}`
      )
      .join("\n\n");

    const userContent = `RELEASE NOTES:\n${releaseNotes}\n\nCANDIDATE PUBLISHED ARTICLES (link only to these):\n${candidateList}`;

    const openaiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
        temperature: 0.3,
        max_tokens: 1800,
      }),
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.json();
      throw new Error(`OpenAI API error: ${error.error?.message || "Unknown error"}`);
    }

    const data = await openaiResponse.json();
    let text = data.choices[0].message.content.trim();
    text = text.replace(/^```json\n?/, "").replace(/\n?```$/, "");

    let result;
    try {
      result = sanitizeAndParseJson(text);
    } catch (parseErr) {
      console.error("Failed to parse related-links response:", text);
      throw new Error("Failed to parse related-link suggestions from OpenAI");
    }

    // Validate against the candidate set — only keep links whose URL is a real,
    // published candidate. This is the final guardrail against hallucinated links.
    const validUrls = new Set(candidates.map((c) => c.url));
    const inlineLinks = (Array.isArray(result.inlineLinks) ? result.inlineLinks : []).filter(
      (l) => l && validUrls.has(l.url)
    );
    const usedUrls = new Set(inlineLinks.map((l) => l.url));
    const relatedArticles = (Array.isArray(result.relatedArticles) ? result.relatedArticles : []).filter(
      (l) => l && validUrls.has(l.url) && !usedUrls.has(l.url)
    );

    req.session.releaseRelatedLinks = {
      inlineLinks,
      relatedArticles,
      analyzedAt: new Date().toISOString(),
    };

    console.log(
      `✅ Related links suggested: ${inlineLinks.length} inline, ${relatedArticles.length} related (from ${candidates.length} candidates)`
    );

    res.json({
      success: true,
      inlineLinks,
      relatedArticles,
      candidatesSearched: candidates.length,
      queriesUsed: queries,
      tokens: data.usage?.total_tokens || 0,
    });
  } catch (err) {
    console.error("suggest-related-links error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;

/**
 * Per-article release analysis (used by the automated scan).
 * Throws OpenAIError for API problems; returns the result object otherwise.
 */
export async function analyzeArticleImpact({ releaseNotes, articleTitle, articleContent, articleSectionName, articleCategoryName, articleImages, articleLastUpdated, analysisHints, matchedFeatures, allFeatures } = {}) {
    if (!releaseNotes || !articleTitle || !articleContent) {
      const err = new Error("releaseNotes, articleTitle, and articleContent are required");
      err.status = 400;
      throw err;
    }

    // Load product context rules
    let productContext = "";
    try {
      const productContextData = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "config", "product-context.json"), "utf-8")
      );
      const rules = productContextData.releaseToDocRules || [];
      if (rules.length > 0) {
        productContext = "\n\nHI MARLEY PRODUCT KNOWLEDGE — use these rules to decide relevance:\n";
        for (const rule of rules) {
          productContext += `- ${rule}\n`;
        }
      }
    } catch (e) {
      // product-context.json not yet created — continue without it
    }

    const rawArticleText = htmlToText(articleContent);
    // Long articles must be analyzed around likely target sections, not simply
    // from their first 8,000 characters where unrelated introductions dominate.
    const articleText = extractRelevantContent(articleContent, analysisHints || [], 8000);

    // Show the model only the release features this article was matched to.
    const focus = buildFocusedReleaseNotes(releaseNotes, matchedFeatures, allFeatures);

    console.log(`🔍 Analyzing article: "${articleTitle}"${rawArticleText.length > articleText.length ? ' (section-aware excerpt)' : ''}`);

    // Build image inventory block for user message (article-specific, so kept out of system prompt)
    let imageInventoryBlock = "";
    if (Array.isArray(articleImages) && articleImages.length > 0) {
      imageInventoryBlock = "ARTICLE IMAGE INVENTORY — screenshots currently in this article:\n";
      articleImages.forEach((img, idx) => {
        const fn = img.filename ? `"${img.filename}"` : "(no filename)";
        imageInventoryBlock += `  ${idx + 1}. Section: "${img.section}"  |  Filename: ${fn}\n`;
      });
      imageInventoryBlock += `When you identify screenshots that need updating, reference the filename and section from this list. If a screenshot's filename is generic (e.g. "Screenshot 2024-10-24 at 11.32.03 AM.png"), still include it — the section context is useful even without a descriptive name.\n`;
      console.log(`   📸 Passing ${articleImages.length} image(s) to AI for analysis`);
    }

    // System prompt is fully static (no per-article variables) so OpenAI can cache it across all
    // article calls within a scan. Per-article context (category, section, images) goes in the user message.
    const systemPrompt = `You are a Help Center content writer for Hi Marley, an insurance communication platform. Given release notes and a Help Center article, determine whether this specific article needs updating — and if so, write the EXACT replacement copy a writer could paste directly.

The article's category, section, and image inventory are provided in the user message. Use that context throughout your analysis.
${productContext}
━━━ STEP 0: FEATURE FIT (do this first) ━━━
The user message lists the release feature(s) matched to this article. Set "documentsFeature" to true ONLY if this article's subject IS that feature's functionality — the article explains how that specific feature, workflow, screen, field, or API works today. Sharing a word, an object (contacts, cases, templates, phone numbers), or a product area is NOT enough. An integration, migration, or API article is not affected by a web-app feature unless the feature text explicitly names that API, webhook, or integration. If documentsFeature is false, return alreadyCovered: true.

━━━ STEP 1: CATEGORY GATE ━━━
This release may contain multiple types of changes (e.g., UI changes AND API changes). You must evaluate this article ONLY against the features that match its category — not the entire release.

Using the Article Location provided in the user message, apply these domain rules:
  • INTEGRATIONS / API / WEBHOOKS / PARTNER articles → only relevant to features that EXPLICITLY change API endpoints, webhook payloads, OAuth flows, SSO behavior, or the setup steps of a named third-party integration (ClaimCenter, Guidewire, Salesforce, Mitchell, etc.). Web app UI changes (inbox, badges, notifications, filters, away status) are NEVER relevant to these articles. EXCEPTION: if a release adds a NEW DATA FIELD to the Contact or Case record (e.g., Contact Prefix, postal code), webhook articles documenting Contact or Case events (e.g., "Contact Updated", "Case Created") ARE relevant — new Contact/Case fields appear in the webhook payload even when the release frames the change as a UI feature. In that case, check whether the article's payload example is missing the new field and propose adding it. The correct field name for Contact Prefix is "contactPrefix" (not "prefix").
  • OPERATOR/ADJUSTER UI articles (Inbox, Cases, Messaging, Personal Settings, Auto Replies, Managing Personal Settings) → relevant to web app UI changes only. Not relevant to API or webhook changes. NOTE: "Managing Your Personal Settings" is OPERATOR/ADJUSTER UI — NOT admin settings — even though the title contains "settings". It documents operator personal preferences: away status, profile dropdown, notification prefs. Always flag it for operator-facing UI changes involving the personal settings dropdown or away/available status.
  • ADMIN/SETTINGS articles → relevant to admin configuration features only. CRITICAL SUBSECTION RULE: Admin Settings is divided into distinct subsections (Notifications, Security, Branding, Integrations, etc.). An article covering the "Notifications" subsection is ONLY relevant to notification configuration features — never to Security, OAuth, or authentication changes. An article covering "Security" is ONLY relevant to authentication, OAuth, SSO, or security features — never to notification settings. A feature in one Admin subsection NEVER affects an article from a different Admin subsection. Check whether the article's title or section name matches the feature's specific subsection before proceeding.
  • POLICYHOLDER / MOBILE articles → relevant to policyholder-facing or mobile features only.
- If NO release features match this article's domain, return alreadyCovered: true immediately. Do not proceed.

━━━ STEP 2: CONTENT GATE (do this second) ━━━
For each release feature you identified as potentially relevant in Step 1:
- Find the SPECIFIC sentence, paragraph, or section in the article content that documents the functionality this feature changes.
- If you CANNOT point to specific existing text that would need to change, this article does not need updating. Return alreadyCovered: true.
- A vague topic overlap is NOT enough. The article must ACTUALLY DOCUMENT the specific thing the release changes.
- NO-OP RULE: Return alreadyCovered: true when the article already states the same behavior, even if you could make the wording sound newer. Never replace text merely to say "enhanced", "new", "improved", or "more effectively" unless the release notes name a concrete new behavior, option, field, workflow, or limitation that is absent or contradicted in the article.
- NO REGRESSION RULE: Never replace a specific existing statement with a vaguer restatement. A proposed edit must add or correct a factual detail supported by the release notes.
- SCOPE RULE: If the release change applies only to some customers, case types, lines of business, or channels (for example, only Service inquiries), and the article's existing text is still true for everyone else, propose an "add_paragraph" note that names who it applies to. Never rewrite or remove the existing text in that case.
- SCREENSHOT RULE: Do not flag a screenshot based only on a feature's name or a generic claim that the UI may have changed. Flag it only when the release notes describe a visual, label, navigation, control, or workflow change that the screenshot is likely to show.

━━━ STEP 3: WRITE THE UPDATE (only if both gates pass) ━━━
Only reach this step if you found: (a) a matching feature domain AND (b) specific article text that needs changing.

HI MARLEY WRITING STYLE:
- Friendly, conversational, warm — like a helpful teammate, not a manual
- Short punchy sentences for impact; explanatory sentences for context
- "you" for operators/adjusters; "they/their" for policyholders
- Em dashes (—) for parenthetical pauses; "Pro tip:" for bonus guidance
- Match the article's exact formatting (bullets, numbered steps, bold labels, etc.)
- Use **double asterisks** in proposedText for bold text, matching the article's existing bold patterns. Examples: **Q:** / **A:** for FAQ entries; **Term:** for defined terms; **Label** for bold callout labels. This renders as <strong> in Zendesk.
- Maximum 3 proposedCopy entries — focus on what matters most
- ${NO_HISTORY_RULE}

TABLE DETECTION — IMPORTANT:
- If the section being updated is an HTML table (e.g. a Request Field Breakdown, Response Fields table, API parameter table, or any tabular data), set "changeType": "table_update" instead of "update_text".
- For table_update entries: set "proposedText" to a clear pipe-delimited representation of ONLY the new row(s) to add, like: "prefix | The prefix or title for the Contact | string | false | \\"prefix\\": \\"Mr.\\""
- Set "instruction" to: "⚠ TABLE UPDATE — add the following row(s) to the [table name] table. Do not use the text below as prose — it represents a table row."
- Never try to reproduce a full HTML table as plain text. Only provide the new values.

SCREENSHOT GUIDANCE:
- The user message includes an ARTICLE IMAGE INVENTORY if this article has screenshots.
- If this article has images in any section you are recommending to update, you MUST populate "screenshotsToUpdate" with those images. Do not skip even if uncertain — flag it so the writer can verify.
- Always include the filename exactly as it appears in the inventory (even generic names like "Screenshot 2024-10-24 at 11.32.03 AM.png"). The section context alone is useful to the writer.
- Write a specific, one-sentence reason explaining what visual element in that section is likely outdated given the release change (e.g. "Shows the old 'Unanswered Case' tag label which has been renamed to 'Needs First Touch'").
- If the article has NO images in the affected sections, leave screenshotsToUpdate empty.
- If this is an API-only / webhook / integration setup article with no UI screenshots, leave screenshotsToUpdate empty.
- Do NOT invent filenames — only reference filenames from the inventory in the user message.

Return ONLY a valid JSON object (no markdown, no code blocks):
{
  "documentsFeature": true,
  "confidence": 0.0,
  "alreadyCovered": false,
  "affectedSections": "Specific section titles that need updating",
  "specificImpact": "1-2 sentences: what specific text in the article needs to change and exactly why",
  "proposedCopy": [
    {
      "feature": "The exact title of the matched release feature this edit comes from",
      "section": "Copy the exact heading text from the article that this change sits under (do not invent sub-headings)",
      "changeType": "update_text | add_to_list | new_section | add_paragraph",
      "instruction": "One sentence: exactly what to do",
      "proposedText": "Exact replacement or addition text in Hi Marley's style. Use \\n for line breaks. Use **double asterisks** for bold text (e.g., **Q:** and **A:** for FAQ entries, **Term:** for defined terms, or any bold label matching the article's existing formatting).",
      "sourceQuote": "An exact quote from the current article that is inaccurate or incomplete. Do not paraphrase.",
      "releaseEvidence": "An exact quote from that feature's release-note text proving the changed behavior. Do not paraphrase."
    }
  ],
  "screenshotsToUpdate": [
    {
      "section": "The section heading where this screenshot appears",
      "filename": "original-filename-from-inventory.png",
      "type": "image | gif | video",
      "reason": "One sentence: what changed in the UI that makes this screenshot outdated"
    }
  ]
}

"confidence" is your honest probability (0.0–1.0) that a Help Center editor would agree this article needs these edits. Use below 0.5 when the link between the feature and the article is indirect.

If alreadyCovered is true, return: { "documentsFeature": false, "confidence": 0, "alreadyCovered": true, "affectedSections": "", "specificImpact": "", "proposedCopy": [], "screenshotsToUpdate": [] }`;

    // Per-article context goes in the user message to keep the system prompt static and cacheable
    const locationContext = (articleCategoryName || articleSectionName)
      ? `Article Location: ${articleCategoryName || "Unknown"} > ${articleSectionName || "Unknown"}\nNote: Only update this article for release features that match its domain (e.g., an Integrations article is not affected by web app UI changes unless the release explicitly mentions API changes).\n`
      : "";
    // Article age is no longer sent to the model: it lowered the bar for flagging
    // older articles and produced loosely related suggestions.
    const ageContext = "";
    const contextBlock = locationContext || ageContext ? `${locationContext}${ageContext}\n` : "";
    const imagesSection = imageInventoryBlock ? `${imageInventoryBlock}\n` : "";

    // Runs once per candidate article. Uses gpt-5.5 at low reasoning effort by default
    // because its "already covered" decisions are final: they get no second check.
    // RELEASE_ANALYSIS_MODEL / RELEASE_ANALYSIS_EFFORT override it for cost or speed.
    const analysisModel = modelFromEnv("RELEASE_ANALYSIS_MODEL", "gpt-5.5");

    // Waits out OpenAI rate limits (429) and transient 5xx instead of failing the article.
    const data = await chatCompletionWithRetry(
      {
        model: analysisModel,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: `${contextBlock}${imagesSection}${focus.text}\n\n---\n\nArticle: "${articleTitle}"\n\nContent:\n${articleText}`,
          },
        ],
        ...modelRequestSettings(analysisModel, { temperature: 0.3, maxTokens: 2500, effort: process.env.RELEASE_ANALYSIS_EFFORT || "low" }),
      },
      { label: `Analyzing "${articleTitle}"` }
    );
    const cachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    if (cachedTokens > 0) {
      console.log(`   💾 Cache hit for "${articleTitle}": ${cachedTokens} prompt tokens served from cache`);
    }
    const choice = data.choices?.[0];
    if (!choice?.message?.content) {
      throw new Error(`OpenAI returned an empty response (finish_reason: ${choice?.finish_reason ?? "none"})`);
    }
    const finishReason = choice.finish_reason;
    const truncated = finishReason === 'length';
    let analysisText = choice.message.content.trim();

    if (truncated) {
      console.warn(`⚠️  Token limit hit for "${articleTitle}" — response was truncated (finish_reason: length). Increase max_tokens if this persists.`);
    }

    // Remove markdown code block formatting if present
    analysisText = analysisText.replace(/^```json\n?/, "").replace(/\n?```$/, "");

    // Parse JSON response
    let analysis;
    let parseError = null;
    try {
      analysis = JSON.parse(analysisText);
    } catch (parseErr) {
      parseError = parseErr.message;
      console.error(`Failed to parse OpenAI response for "${articleTitle}":`, analysisText.slice(0, 200));
      // Default to excluded on parse failure — safer than including unverified articles
      analysis = {
        alreadyCovered: true,
        affectedSections: "",
        specificImpact: "",
        proposedCopy: [],
        screenshotsToUpdate: [],
      };
    }

    if (!analysis.alreadyCovered && !hasTraceableChangeEvidence(analysis, rawArticleText, releaseNotes)) {
      console.warn(`⚠️  Ignoring unsupported recommendation for "${articleTitle}" — no traceable source and release-note evidence`);
      analysis = {
        alreadyCovered: true,
        affectedSections: "",
        specificImpact: "",
        proposedCopy: [],
        screenshotsToUpdate: [],
      };
    }

    const notCovered = { alreadyCovered: true, affectedSections: "", specificImpact: "", proposedCopy: [], screenshotsToUpdate: [] };
    let rejection = null;
    if (!analysis.alreadyCovered && analysis.documentsFeature === false) {
      rejection = { stage: "feature-fit", reason: "the model judged that this article does not document the matched feature" };
    }
    if (!analysis.alreadyCovered && !rejection) {
      const featureCheck = checkEditsMatchFeatures(analysis.proposedCopy, focus);
      if (!featureCheck.ok) rejection = { stage: "feature-check", reason: featureCheck.reason };
    }
    let review = null;
    if (!analysis.alreadyCovered && !rejection) {
      review = await verifyArticleRecommendation({
        articleTitle,
        location: `${articleCategoryName || "Unknown"} > ${articleSectionName || "Unknown"}`,
        articleText,
        focus,
        analysis,
      });
      if (review && !review.skipped && review.keep === false) {
        rejection = { stage: "second-check", reason: review.reason || "the second check judged the link too weak" };
      }
    }
    if (rejection) {
      console.warn(`⚠️  Removed "${articleTitle}" (${rejection.stage}): ${rejection.reason}`);
      analysis = { ...notCovered, documentsFeature: false };
    }
    const confidences = [analysis.confidence, review && !review.skipped ? review.confidence : null]
      .map(Number).filter((value) => Number.isFinite(value) && value >= 0 && value <= 1);
    const modelConfidence = analysis.alreadyCovered || !confidences.length ? null : Math.min(...confidences);

    const screenshotsToUpdate = Array.isArray(analysis.screenshotsToUpdate)
      ? analysis.screenshotsToUpdate
      : [];

    if (screenshotsToUpdate.length > 0) {
      console.log(`   📸 AI flagged ${screenshotsToUpdate.length} screenshot(s) in "${articleTitle}" for updating`);
    }

    return {
      success: true,
      alreadyCovered: analysis.alreadyCovered ?? true,
      affectedSections: analysis.affectedSections || "",
      specificImpact: analysis.specificImpact || "",
      proposedCopy: analysis.proposedCopy || [],
      screenshotsToUpdate,
      documentsFeature: analysis.documentsFeature ?? null,
      modelConfidence,
      featureFocus: { usedFallback: focus.usedFallback, matchedFeatures: focus.matched.map((feature) => feature.title) },
      review: review ? { model: review.model, keep: review.keep, confidence: review.confidence, reason: review.reason, skipped: !!review.skipped } : null,
      rejection,
      truncated,
      parseError,
    };
}

/**
 * Skeptical second check on an article the first pass wants to edit. Uses a
 * stronger model (RELEASE_VERIFY_MODEL, default gpt-5.5; "off" disables).
 * Only runs on flagged articles, so it adds a handful of calls per scan.
 */
async function verifyArticleRecommendation({ articleTitle, location, articleText, focus, analysis }) {
  const model = String(process.env.RELEASE_VERIFY_MODEL || "gpt-5.5").trim();
  if (!model || /^(off|none|false|0)$/i.test(model)) return null;
  const features = focus.usedFallback
    ? "No specific feature was matched; the first pass chose from the full release notes."
    : focus.matched.map((feature) => `### ${feature.title}\n${feature.text}`).join("\n\n");
  const edits = (analysis.proposedCopy || []).map((edit, index) =>
    `${index + 1}. Feature: ${edit.feature || "(none)"}\n   Section: ${edit.section}\n   Instruction: ${edit.instruction}\n   Article currently says: "${edit.sourceQuote}"\n   Release notes say: "${edit.releaseEvidence}"\n   Proposed text: ${edit.proposedText}`).join("\n\n");
  const body = {
    model,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: `You are a skeptical senior editor for the Hi Marley Help Center (an insurance communication platform). A first-pass assistant wants to edit a Help Center article because of a product release. Your job is to stop edits that attach a release feature to an article that does not really document it.

Keep the recommendation only if BOTH are true:
1. The article's subject IS the released feature's functionality (it explains how that feature, screen, workflow, field, or API works today). Sharing a word, an object (contacts, cases, templates, phone numbers), or a product area is not enough. Integration, migration, SFTP, webhook, and API articles are only affected when the feature text explicitly names that API, webhook, or integration.
2. Without the edit, a reader of this article would be misled or miss something they need about the change.

Return ONLY JSON: {"keep": true|false, "confidence": 0.0-1.0, "reason": "one plain-English sentence"}`,
      },
      {
        role: "user",
        content: `Article: "${articleTitle}"\nLocation: ${location}\n\nRELEASE FEATURE(S):\n${features}\n\nPROPOSED EDITS:\n${edits}\n\nARTICLE CONTENT (excerpt):\n${articleText}`,
      },
    ],
  };
  Object.assign(body, isReasoningModel(model)
    ? { max_completion_tokens: 4000, reasoning_effort: process.env.RELEASE_VERIFY_EFFORT || "medium" }
    : { temperature: 0.2, max_tokens: 400 });
  try {
    const data = await chatCompletionWithRetry(body, { label: `Second check "${articleTitle}"` });
    const parsed = JSON.parse(String(data.choices?.[0]?.message?.content || "{}").replace(/^```json\n?|\n?```$/g, ""));
    return { model, keep: parsed.keep !== false, confidence: Number(parsed.confidence), reason: String(parsed.reason || "") };
  } catch (err) {
    if (err instanceof OpenAIError && err.fatal) throw err;
    console.warn(`⚠️  Second check skipped for "${articleTitle}": ${err.message}`);
    return { model, keep: true, skipped: true, confidence: null, reason: `Second check could not run: ${err.message}` };
  }
}

/**
 * POST /api/release-notes/analyze-article-impact
 * Body: { releaseNotes, articleTitle, articleContent, articleSectionName, articleCategoryName,
 *         articleImages, analysisHints, matchedFeatures, allFeatures }
 */
router.post("/analyze-article-impact", requireAuth, async (req, res) => {
  try {
    res.json(await analyzeArticleImpact(req.body || {}));
  } catch (err) {
    if (err.status === 400 && !(err instanceof OpenAIError)) {
      return res.status(400).json({ success: false, error: err.message });
    }
    console.error("Error analyzing article impact:", err.message);
    if (err instanceof OpenAIError) {
      // Pass the real cause through (429 rate limit / quota, 502 upstream) with flags the
      // scanner uses to decide whether to keep going — never a bare 500.
      return res.status(err.status === 429 ? 429 : err.status >= 500 ? 502 : 500).json({
        success: false,
        error: err.message,
        code: err.code,
        retryable: err.retryable,
        fatal: err.fatal,
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/release-notes/manual-prompt
 * Export the analyze-impact prompt for manual use in ChatGPT.
 * Returns the full formatted prompt (system + user message) as copyable text.
 */
router.get("/manual-prompt", requireAuth, async (req, res) => {
  try {
    const releaseNotes = req.session?.releaseNotes;
    if (!releaseNotes) {
      return res.status(400).json({
        success: false,
        error: "No release notes found in session. Please save your release notes first.",
      });
    }

    const { systemPrompt, userContent } = await buildAnalyzeImpactMessages(
      releaseNotes,
      req.session.pdfImageData
    );

    const divider = "─".repeat(60);
    const combined = `[SYSTEM INSTRUCTIONS — paste into ChatGPT's custom instructions or as the first message]\n\n${systemPrompt}\n\n${divider}\n\n[YOUR MESSAGE — paste this as your message to ChatGPT]\n\n${userContent}`;

    res.json({ success: true, combined, systemPrompt, userMessage: userContent });
  } catch (err) {
    console.error("Error building manual prompt:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/release-notes/manual-import
 * Accept the JSON response pasted from ChatGPT and store it in session
 * exactly as /analyze-impact would. Allows the rest of the flow to continue normally.
 * Body: { responseText: string }
 */
router.post("/manual-import", requireAuth, async (req, res) => {
  try {
    const { responseText } = req.body;
    if (!responseText || typeof responseText !== "string") {
      return res.status(400).json({ success: false, error: "responseText is required" });
    }

    // Parse the ChatGPT response using the shared sanitizer, which handles:
    //   • Markdown code fences  (```json ... ```)
    //   • Unicode "smart" quotes  (" " ' ')
    //   • Unescaped interior double-quotes  e.g. "field name "contactPrefix"."
    let analysis;
    try {
      analysis = sanitizeAndParseJson(responseText);
    } catch (parseErr) {
      return res.status(400).json({
        success: false,
        error: `Could not parse the response as JSON. Make sure you copied the full JSON output from ChatGPT. (Parse error: ${parseErr.message})`,
      });
    }

    // Support both field name variants (featureChanges / affectedFeatures)
    if (analysis.featureChanges && !analysis.affectedFeatures) {
      analysis.affectedFeatures = analysis.featureChanges;
    }

    if (!Array.isArray(analysis.affectedFeatures)) {
      return res.status(400).json({ success: false, error: "Missing affectedFeatures array in response" });
    }
    if (!Array.isArray(analysis.recommendedArticles)) {
      return res.status(400).json({ success: false, error: "Missing recommendedArticles array in response" });
    }
    if (!Array.isArray(analysis.searchQueries)) {
      return res.status(400).json({ success: false, error: "Missing searchQueries array in response" });
    }

    // Normalize articles: convert bare strings and strip any markdown link format
    // from url fields  e.g.  "[https://…](https://…)"  →  "https://…"
    const normalizedArticles = analysis.recommendedArticles.map((a) => {
      if (typeof a === "string") return { title: a, reason: "" };
      if (a.url && typeof a.url === "string") {
        const mdLink = a.url.match(/\[.*?\]\((https?:\/\/[^)]+)\)/);
        if (mdLink) a = { ...a, url: mdLink[1] };
      }
      return a;
    });

    // Store in session — identical shape to what /analyze-impact stores
    req.session.releaseImpactAnalysis = {
      affectedFeatures: analysis.affectedFeatures,
      recommendedArticles: normalizedArticles,
      searchQueries: analysis.searchQueries,
      analyzedAt: new Date().toISOString(),
    };

    console.log(`✅ Manual import: ${analysis.affectedFeatures.length} features, ${normalizedArticles.length} articles, ${analysis.searchQueries.length} queries`);

    res.json({
      success: true,
      affectedFeatures: analysis.affectedFeatures,
      recommendedArticles: normalizedArticles,
      searchQueries: analysis.searchQueries,
    });
  } catch (err) {
    console.error("Manual import error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});
