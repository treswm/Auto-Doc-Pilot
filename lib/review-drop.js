/**
 * Per-article review Drops.
 *
 * After "Apply selected updates now" edits an existing Help Center article,
 * this module builds a single self-contained HTML page (a Drop) that lets a
 * product manager step through every proposed edit, approve or deny each one,
 * and download the resulting article HTML to send back. It also publishes the
 * page with the Hi Marley `drop` CLI and builds a PDF index of all the links.
 *
 * Nothing here talks to OpenAI or Zendesk. A failure here never undoes or
 * blocks the article update itself — callers treat it as best-effort.
 */

import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import PDFDocument from "pdfkit";

const DROP_VIEW_BASE = process.env.DROP_VIEW_BASE || "https://drop.himarley.ai/view";

export function reviewDropsEnabled() {
  return !/^(0|false|off|no)$/i.test(String(process.env.REVIEW_DROPS ?? "on").trim());
}

function slugPart(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Stable slug, so re-running the same article for the same release updates one Drop. */
export function reviewDropSlug(releaseLabel, articleId) {
  const release = slugPart(releaseLabel).slice(0, 40) || "release";
  return `adp-${release}-${slugPart(articleId)}`.replace(/-+/g, "-").slice(0, 80);
}

/** Embeds JSON inside <script type="application/json"> without letting it close the tag. */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Turns the section-by-section revision log into review data.
 * Each change is one revised section; each edit inside it is one reviewable step.
 */
export function buildReviewData({ article, originalHtml, sectionChanges, releaseLabel, editUrl, slug, generatedAt }) {
  const changes = (sectionChanges || []).map((change, changeIndex) => ({
    id: `c${changeIndex + 1}`,
    section: String(change.section || ""),
    before: String(change.before || ""),
    after: String(change.after || ""),
    edits: (change.edits || []).map((edit, editIndex) => ({
      id: `c${changeIndex + 1}e${editIndex + 1}`,
      feature: String(edit?.feature || ""),
      changeType: String(edit?.changeType || ""),
      instruction: String(edit?.instruction || ""),
      proposedText: String(edit?.proposedText || ""),
      sourceQuote: String(edit?.sourceQuote || ""),
      releaseEvidence: String(edit?.releaseEvidence || ""),
    })),
  })).filter((change) => change.edits.length > 0);

  return {
    version: 1,
    slug,
    articleId: article.id,
    articleTitle: article.title,
    articleUrl: article.html_url || null,
    editUrl: editUrl || null,
    release: releaseLabel || "",
    generatedAt: generatedAt || new Date().toISOString(),
    baseHtml: String(originalHtml || ""),
    changes,
  };
}

export function countEdits(reviewData) {
  return reviewData.changes.reduce((total, change) => total + change.edits.length, 0);
}

/** The full, self-contained Drop page. */
export function buildReviewDropHtml(reviewData) {
  const title = `Review: ${reviewData.articleTitle}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${REVIEW_CSS}</style>
</head>
<body>
<header class="bar" id="bar">
  <div class="bar-row">
    <div class="bar-title">
      <span class="eyebrow">Article review${reviewData.release ? ` · ${escapeHtml(reviewData.release)}` : ""}</span>
      <strong>${escapeHtml(reviewData.articleTitle)}</strong>
    </div>
    <div class="bar-nav">
      <button type="button" id="prev" class="icon" aria-label="Previous edit" title="Previous edit (←)">‹</button>
      <span id="count" class="count" aria-live="polite"></span>
      <button type="button" id="next" class="icon" aria-label="Next edit" title="Next edit (→)">›</button>
    </div>
    <div class="bar-decide">
      <button type="button" id="approve" class="decide yes" title="Approve this edit (A)">Approve</button>
      <button type="button" id="deny" class="decide no" title="Deny this edit (D)">Deny</button>
    </div>
    <div class="bar-end">
      <span id="tally" class="tally"></span>
      <button type="button" id="finish" class="finish">Finish</button>
    </div>
  </div>
  <div class="steps" id="steps" role="tablist" aria-label="Edits"></div>
</header>

<main class="wrap">
  <section class="intro">
    <h1>${escapeHtml(reviewData.articleTitle)}</h1>
    <p>Auto Doc Pilot updated this Help Center article from the release notes. Please review each proposed edit and choose <b>Approve</b> or <b>Deny</b>. When the last edit has a decision, the page jumps to <b>Submit your decision</b> at the bottom. Submit it there and the Help Center team is notified.</p>
    <p class="meta" id="meta"></p>
    <p class="note">These edits are already live in Zendesk. Approve keeps an edit. Deny means the Help Center team will roll that part back using the file you send.</p>
    <p class="keys">Keyboard: <kbd>←</kbd> <kbd>→</kbd> move between edits · <kbd>A</kbd> approve · <kbd>D</kbd> deny</p>
  </section>

  <div id="changes"></div>

  <section class="export" id="export">
    <h2>Submit your decision</h2>
    <div id="locked" class="locked">Decide every edit first. <span id="left"></span></div>
    <div id="ready" hidden>
      <label class="field">Your name <input type="text" id="reviewer" autocomplete="name" placeholder="e.g. Jordan Lee"></label>
      <label class="field">Overall comments (optional) <textarea id="overall" rows="3" placeholder="Anything the Help Center team should know"></textarea></label>
      <ul id="summary" class="summary"></ul>
      <div id="manual" class="manual" hidden></div>
      <div class="actions">
        <button type="button" id="submit" class="primary">Submit your decision</button>
        <button type="button" id="download" class="secondary">Download reviewed HTML</button>
        <button type="button" id="copy" class="secondary">Copy article HTML</button>
        <span id="copied" class="copied" hidden>Copied</span>
      </div>
      <p id="submit-status" class="submit-status" role="status" aria-live="polite" hidden></p>
      <details class="preview">
        <summary>Preview the article with only the approved edits</summary>
        <div id="final-preview" class="article"></div>
      </details>
    </div>
  </section>
</main>

<script type="application/json" id="review-data">${jsonForScript(reviewData)}</script>
<script>${REVIEW_JS}</script>
</body>
</html>
`;
}

function dropCliPath() {
  if (process.env.DROP_CLI) return process.env.DROP_CLI;
  const managed = path.join(os.homedir(), ".drop", "bin", "drop");
  return fs.existsSync(managed) ? managed : "drop";
}

function runDrop(args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(dropCliPath(), args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
    }, (error, stdout, stderr) => {
      const output = `${stdout || ""}\n${stderr || ""}`.replace(/\u001b\[[0-9;]*m/g, "");
      if (error) {
        const reason = error.code === "ENOENT"
          ? "The Drop CLI is not installed on this computer. Run: curl -fsSL https://drop.himarley.xyz/install-drop.sh | bash"
          : /not logged in|authentication failed|unauthori[sz]ed/i.test(output)
            ? "The Drop CLI is not signed in. Run: drop login --server https://drop.himarley.xyz"
            : `Drop publishing failed: ${output.trim().split("\n").filter(Boolean).slice(-3).join(" ") || error.message}`;
        reject(new Error(reason));
        return;
      }
      resolve(output);
    });
  });
}

export function reviewDropShareEnabled() {
  return !/^(0|false|off|no|private)$/i.test(String(process.env.REVIEW_DROP_SHARE ?? "internal").trim());
}

function parseJsonOutput(output) {
  const start = output.search(/[[{]/);
  if (start === -1) return null;
  const end = Math.max(output.lastIndexOf("]"), output.lastIndexOf("}"));
  try { return JSON.parse(output.slice(start, end + 1)); } catch { return null; }
}

const SHARE_LINK_NAME = "PM review";

/** Returns the Drop's internal (SSO) "PM review" share link, creating it once. */
async function internalShareUrl(slug) {
  const listed = parseJsonOutput(await runDrop(["shares", "list", slug, "--json"]));
  const existing = Array.isArray(listed)
    ? listed.find((link) => link?.name === SHARE_LINK_NAME && link.enabled !== false && !link.isExternal && !link.hasPassword && link.url)
    : null;
  if (existing) return existing.url;
  const created = parseJsonOutput(await runDrop(["shares", "create", slug, "--name", SHARE_LINK_NAME, "--json"]));
  return created?.url || null;
}

/** Publishes (or updates) a Drop and returns its shareable URL. */
export async function publishDrop({ html, slug, name, description, notes, tags = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adp-review-drop-"));
  const file = path.join(dir, `${slug}.html`);
  try {
    fs.writeFileSync(file, html, { mode: 0o600 });
    const args = ["create", file, "--slug", slug, "--name", String(name).slice(0, 120)];
    if (description) args.push("--description", String(description).slice(0, 300));
    if (notes) args.push("--notes", String(notes).slice(0, 200));
    for (const tag of tags) if (tag) args.push("--tag", slugPart(tag).slice(0, 50));
    const output = await runDrop(args);
    const match = output.match(new RegExp(`https?://[^\\s"'<>]+/view/${slug}\\b`));
    const result = { slug, url: match ? match[0] : `${DROP_VIEW_BASE}/${slug}`, shareUrl: null, shareError: null };

    // New Droplets are private to their owner. By default, also give each one an
    // internal share link (Hi Marley sign-in only) so the PM can open it.
    // REVIEW_DROP_SHARE=off keeps Drops private. One "PM review" link per Drop is
    // reused, so re-running an article does not pile up duplicate links.
    if (reviewDropShareEnabled()) {
      try {
        result.shareUrl = await internalShareUrl(slug);
        if (result.shareUrl) result.url = result.shareUrl;
        else result.shareError = "Drop did not return a share link.";
      } catch (shareErr) {
        result.shareError = shareErr.message;
      }
    }
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Builds review data, writes a local copy, and publishes the Drop. */
export async function createArticleReviewDrop({ article, originalHtml, sectionChanges, releaseLabel, editUrl }) {
  const slug = reviewDropSlug(releaseLabel, article.id);
  const reviewData = buildReviewData({ article, originalHtml, sectionChanges, releaseLabel, editUrl, slug });
  const editCount = countEdits(reviewData);
  if (!editCount) throw new Error("No reviewable edits were recorded for this article.");
  const html = buildReviewDropHtml(reviewData);

  const localDir = path.join(process.cwd(), "output", "review-drops");
  fs.mkdirSync(localDir, { recursive: true });
  const localPath = path.join(localDir, `${slug}.html`);
  fs.writeFileSync(localPath, html);

  const published = await publishDrop({
    html,
    slug,
    name: `Review: ${article.title}${releaseLabel ? ` (${releaseLabel})` : ""}`,
    description: `${editCount} proposed edit${editCount === 1 ? "" : "s"} to the Help Center article "${article.title}". Approve or deny each, then download the reviewed HTML.`,
    notes: `Auto Doc Pilot review generated ${reviewData.generatedAt}`,
    tags: ["auto-doc-pilot", releaseLabel ? `adp-${slugPart(releaseLabel)}` : ""],
  });
  return {
    ...published,
    privateUrl: `${DROP_VIEW_BASE}/${slug}`,
    articleId: article.id,
    title: article.title,
    editCount,
    sectionCount: reviewData.changes.length,
    editUrl: editUrl || null,
    articleUrl: article.html_url || null,
    localPath,
    createdAt: reviewData.generatedAt,
  };
}

/** PDF index: each article title with a clickable link to its review Drop. */
export function buildReviewIndexPdf({ releaseLabel, drops, generatedAt = new Date() }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 54, size: "LETTER", info: { Title: `Article reviews${releaseLabel ? ` — ${releaseLabel}` : ""}` } });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const navy = "#263456";
    const slate = "#415271";
    const link = "#1F6FB2";

    doc.fillColor(navy).font("Helvetica-Bold").fontSize(20).text(`Help Center article reviews${releaseLabel ? ` — ${releaseLabel}` : ""}`);
    doc.moveDown(0.3);
    doc.fillColor(slate).font("Helvetica").fontSize(10)
      .text(`Generated ${generatedAt.toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" })} · ${drops.length} article${drops.length === 1 ? "" : "s"}`);
    doc.moveDown(0.8);
    doc.fillColor(slate).fontSize(11).text(
      "Open each link, approve or deny every proposed edit, then select \"Submit your decision\" at the bottom of the page.",
      { lineGap: 2 },
    );
    doc.moveDown(0.8);
    doc.strokeColor("#D8DCDE").lineWidth(1).moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke();
    doc.moveDown(0.8);

    // Three-column table: article title | live article link | review Drop link.
    const left = doc.page.margins.left;
    const tableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const cols = [
      { x: left, w: tableWidth * 0.46 },
      { x: left + tableWidth * 0.46, w: tableWidth * 0.27 },
      { x: left + tableWidth * 0.73, w: tableWidth * 0.27 },
    ];
    const pad = 6;
    const bottom = doc.page.height - doc.page.margins.bottom;

    const header = () => {
      const y = doc.y;
      doc.rect(left, y, tableWidth, 22).fill(navy);
      doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(10);
      ["Article title", "Live article", "Review Drop"].forEach((label, i) => {
        doc.text(label, cols[i].x + pad, y + 6, { width: cols[i].w - pad * 2, lineBreak: false });
      });
      doc.y = y + 22;
    };
    header();

    drops.forEach((drop, index) => {
      doc.font("Helvetica-Bold").fontSize(10.5);
      const titleHeight = doc.heightOfString(drop.title || "", { width: cols[0].w - pad * 2 });
      const rowHeight = Math.max(titleHeight, 14) + pad * 2;
      if (doc.y + rowHeight > bottom) { doc.addPage(); header(); }
      const y = doc.y;
      if (index % 2 === 1) doc.rect(left, y, tableWidth, rowHeight).fill("#F4F6FA");
      doc.fillColor(navy).font("Helvetica-Bold").fontSize(10.5)
        .text(drop.title || "", cols[0].x + pad, y + pad, { width: cols[0].w - pad * 2 });
      doc.font("Helvetica").fontSize(10);
      const linkCell = (col, label, url) => {
        if (url) doc.fillColor(link).text(label, col.x + pad, y + pad, { width: col.w - pad * 2, link: url, underline: true, lineBreak: false });
        else doc.fillColor(slate).text("—", col.x + pad, y + pad, { width: col.w - pad * 2, lineBreak: false });
      };
      linkCell(cols[1], "Open live article", drop.articleUrl);
      linkCell(cols[2], "Open review Drop", drop.url);
      doc.strokeColor("#D8DCDE").lineWidth(0.5).moveTo(left, y + rowHeight).lineTo(left + tableWidth, y + rowHeight).stroke();
      doc.y = y + rowHeight;
    });

    if (!drops.length) doc.fillColor(slate).fontSize(11).text("No review Drops were created in this run.");
    doc.end();
  });
}

const REVIEW_CSS = String.raw`
:root{--navy:#263456;--slate:#415271;--coral:#F9685D;--teal:#65C9C9;--orange:#FCA463;--bg:#F6F7FA;--card:#fff;--line:#E1E5EC;--green:#1E8A5A;--green-bg:#E7F6EE;--red:#C2362B;--red-bg:#FDECEA;--del:#FBE3E1;--ins:#DFF5E8}
*{box-sizing:border-box}
html{scroll-padding-top:120px}
body{margin:0;background:var(--bg);color:var(--slate);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1,h2,h3{color:var(--navy);line-height:1.25}
.bar{position:sticky;top:0;z-index:10;background:var(--navy);color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.15)}
.bar-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px 18px;max-width:1100px;margin:0 auto;padding:10px 16px}
.bar-title{flex:1 1 220px;min-width:0;display:flex;flex-direction:column}
.bar-title strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.eyebrow{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--teal)}
.bar-nav,.bar-decide,.bar-end{display:flex;align-items:center;gap:8px}
.icon{width:34px;height:34px;border-radius:8px;border:1px solid rgba(255,255,255,.35);background:transparent;color:#fff;font-size:22px;line-height:1;cursor:pointer}
.icon:disabled{opacity:.35;cursor:default}
.count{min-width:54px;text-align:center;font-variant-numeric:tabular-nums}
.decide{border:0;border-radius:8px;padding:8px 16px;font-weight:600;cursor:pointer;background:rgba(255,255,255,.14);color:#fff}
.decide.yes.on{background:var(--green)} .decide.no.on{background:var(--red)}
.decide.yes:hover{outline:2px solid #8fd9b5} .decide.no:hover{outline:2px solid #f5aaa3}
.tally{font-size:13px;color:#d6dcea}
.finish{border:0;border-radius:8px;padding:8px 14px;font-weight:600;background:var(--coral);color:#fff;cursor:pointer}
.steps{display:flex;gap:4px;max-width:1100px;margin:0 auto;padding:0 16px 10px}
.step{flex:1;height:6px;border-radius:3px;border:0;padding:0;background:rgba(255,255,255,.25);cursor:pointer}
.step.approved{background:#5BD39A}.step.denied{background:#FF8A80}.step.current{outline:2px solid #fff;outline-offset:1px}
.wrap{max-width:1100px;margin:0 auto;padding:24px 16px 80px}
.intro{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px 24px;margin-bottom:24px}
.intro h1{margin:0 0 8px;font-size:24px}
.meta{font-size:13px}
.meta a{color:#1F6FB2}
.note{background:#FFF4E8;border-left:4px solid var(--orange);padding:8px 12px;border-radius:6px}
.keys{font-size:13px;color:#6b7891}
kbd{border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:0 5px;background:#fff;font:12px ui-monospace,monospace}
.change{background:var(--card);border:1px solid var(--line);border-radius:12px;margin-bottom:24px;overflow:hidden}
.change-head{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
.change-head h2{margin:0;font-size:18px}
.change-head .where{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6b7891}
.edit{padding:16px 20px;border-bottom:1px solid var(--line);border-left:5px solid transparent;transition:background .15s}
.edit.current{background:#F2F8FF;border-left-color:var(--teal)}
.edit.approved{border-left-color:var(--green)} .edit.denied{border-left-color:var(--red)}
.edit-top{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap}
.edit-num{font-weight:700;color:var(--navy)}
.badge{font-size:12px;font-weight:700;border-radius:999px;padding:2px 10px;background:#EEF1F6;color:#6b7891}
.badge.approved{background:var(--green-bg);color:var(--green)} .badge.denied{background:var(--red-bg);color:var(--red)}
.edit p{margin:8px 0}
.label{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#6b7891;display:block;margin-top:10px}
.quote{white-space:pre-wrap;background:#F7F8FB;border-radius:8px;padding:8px 12px;margin:4px 0}
.edit-actions{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;align-items:flex-start}
.edit-actions button{border:1px solid var(--line);border-radius:8px;padding:6px 14px;font-weight:600;background:#fff;cursor:pointer;color:var(--slate)}
.edit-actions .a.on{background:var(--green);border-color:var(--green);color:#fff}
.edit-actions .d.on{background:var(--red);border-color:var(--red);color:#fff}
.edit-actions textarea{flex:1 1 260px;min-height:34px;border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:inherit;font-size:14px;resize:vertical}
.why{font-size:13px}
.why summary{cursor:pointer;color:#1F6FB2}
.diff{padding:16px 20px}
.tabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}
.tabs button{border:1px solid var(--line);background:#fff;border-radius:999px;padding:4px 12px;font-size:13px;cursor:pointer;color:var(--slate)}
.tabs button.on{background:var(--navy);border-color:var(--navy);color:#fff}
.pane{border:1px solid var(--line);border-radius:8px;padding:12px 16px;background:#fff;overflow-x:auto}
.pane.text{white-space:pre-wrap}
.pane del{background:var(--del);color:#8c1d14;text-decoration:line-through}
.pane ins{background:var(--ins);color:#0e5a37;text-decoration:none}
.article img{max-width:100%;height:auto}
.article table{border-collapse:collapse;max-width:100%}
.article td,.article th{border:1px solid var(--line);padding:4px 8px}
.export{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px 24px}
.export h2{margin-top:0}
.locked{background:#F7F8FB;border-radius:8px;padding:12px}
.field{display:block;margin:10px 0;font-weight:600;color:var(--navy)}
.field input,.field textarea{display:block;width:100%;margin-top:4px;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;font-weight:400}
.summary{list-style:none;padding:0}
.summary li{padding:6px 0;border-bottom:1px solid var(--line)}
.summary .ok{color:var(--green);font-weight:700} .summary .no{color:var(--red);font-weight:700}
.manual{background:#FFF4E8;border-radius:8px;padding:10px 14px;margin:10px 0}
.actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:14px 0}
.primary{border:0;border-radius:8px;padding:10px 18px;font-weight:700;background:var(--coral);color:#fff;cursor:pointer}
.secondary{border:1px solid var(--line);border-radius:8px;padding:10px 18px;font-weight:600;background:#fff;color:var(--navy);cursor:pointer}
.copied{color:var(--green);font-weight:700}
.submit-status{margin:12px 0 0;padding:10px 12px;border-radius:8px;background:#F4F6FA;color:var(--slate)}
.submit-status.ok{background:#E7F5EE;color:#1E6B49;font-weight:600}
.submit-status.bad{background:#FCEDEB;color:#A52D23}
.preview summary{cursor:pointer;color:#1F6FB2;margin:8px 0}
.preview .article{border:1px solid var(--line);border-radius:8px;padding:12px 16px}
@media (max-width:640px){.bar-row{gap:8px}.bar-title{flex-basis:100%}.tally{display:none}.change-head,.edit,.diff{padding-left:14px;padding-right:14px}}
`;

const REVIEW_JS = String.raw`
(function () {
  "use strict";
  var DATA = JSON.parse(document.getElementById("review-data").textContent);
  var $ = function (id) { return document.getElementById(id); };
  var STORE_KEY = "adp-review:" + DATA.slug + ":" + DATA.generatedAt;

  var steps = [];
  DATA.changes.forEach(function (change) {
    change.edits.forEach(function (edit) { steps.push({ change: change, edit: edit }); });
  });

  var state = { decisions: {}, notes: {}, reviewer: "", overall: "" };
  try { var saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); if (saved && typeof saved === "object") { state = Object.assign(state, saved); } } catch (e) {}
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {} }

  var current = 0;

  function sanitize(html) {
    var doc = new DOMParser().parseFromString("<div>" + html + "</div>", "text/html");
    var root = doc.body.firstChild;
    root.querySelectorAll("script,style,iframe,object,embed,form,link,meta").forEach(function (el) { el.remove(); });
    root.querySelectorAll("*").forEach(function (el) {
      Array.prototype.slice.call(el.attributes).forEach(function (attr) {
        var name = attr.name.toLowerCase();
        if (name.indexOf("on") === 0 || (/^(href|src|xlink:href|action)$/.test(name) && /^\s*javascript:/i.test(attr.value))) { el.removeAttribute(attr.name); }
      });
      if (el.tagName === "A") { el.setAttribute("target", "_blank"); el.setAttribute("rel", "noopener"); }
    });
    return root.innerHTML;
  }
  function textOf(html) {
    var doc = new DOMParser().parseFromString("<div>" + html + "</div>", "text/html");
    doc.body.querySelectorAll("p,li,h1,h2,h3,h4,h5,h6,tr,br,div").forEach(function (el) { el.insertAdjacentText("afterend", "\n"); });
    return doc.body.textContent.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
  }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  // Word-level diff (longest common subsequence). Falls back to a whole-block diff when huge.
  function wordDiff(a, b) {
    var x = a.split(/(\s+)/), y = b.split(/(\s+)/);
    var n = x.length, m = y.length;
    if (n * m > 4000000) { return "<del>" + esc(a) + "</del>\n<ins>" + esc(b) + "</ins>"; }
    var dp = new Array(n + 1);
    for (var i = 0; i <= n; i++) { dp[i] = new Uint32Array(m + 1); }
    for (i = n - 1; i >= 0; i--) { for (var j = m - 1; j >= 0; j--) { dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]); } }
    var out = [], i2 = 0, j2 = 0, del = [], ins = [];
    function flush() { if (del.length) { out.push("<del>" + esc(del.join("")) + "</del>"); del = []; } if (ins.length) { out.push("<ins>" + esc(ins.join("")) + "</ins>"); ins = []; } }
    while (i2 < n && j2 < m) {
      if (x[i2] === y[j2]) { flush(); out.push(esc(x[i2])); i2++; j2++; }
      else if (dp[i2 + 1][j2] >= dp[i2][j2 + 1]) { del.push(x[i2++]); }
      else { ins.push(y[j2++]); }
    }
    while (i2 < n) { del.push(x[i2++]); }
    while (j2 < m) { ins.push(y[j2++]); }
    flush();
    return out.join("");
  }

  function decisionOf(edit) { return state.decisions[edit.id] || "pending"; }

  // Resulting article: start from the original article and apply a revised
  // section only when every edit in that section was approved.
  function buildResult() {
    var html = DATA.baseHtml, partial = [], conflicts = [];
    DATA.changes.forEach(function (change) {
      var verdicts = change.edits.map(decisionOf);
      var allYes = verdicts.every(function (v) { return v === "approved"; });
      var someYes = verdicts.some(function (v) { return v === "approved"; });
      if (allYes) {
        var at = html.indexOf(change.before);
        if (at === -1) { conflicts.push(change); return; }
        html = html.slice(0, at) + change.after + html.slice(at + change.before.length);
      } else if (someYes) {
        partial.push(change);
      }
    });
    return { html: html, partial: partial, conflicts: conflicts };
  }

  function renderChanges() {
    var host = $("changes");
    host.innerHTML = "";
    var n = 0;
    DATA.changes.forEach(function (change) {
      var card = document.createElement("section");
      card.className = "change";
      card.innerHTML = '<div class="change-head"><h2></h2><span class="where">Section of the article</span></div>';
      card.querySelector("h2").textContent = change.section;
      change.edits.forEach(function (edit) {
        var idx = n++;
        var row = document.createElement("div");
        row.className = "edit";
        row.id = "edit-" + edit.id;
        row.setAttribute("data-step", String(idx));
        row.innerHTML =
          '<div class="edit-top"><span class="edit-num">Edit ' + (idx + 1) + ' of ' + steps.length + '</span><span class="badge"></span></div>' +
          '<p class="instr"></p>' +
          (edit.proposedText ? '<span class="label">Proposed wording</span><div class="quote proposed"></div>' : "") +
          ((edit.sourceQuote || edit.releaseEvidence || edit.feature) ? '<details class="why"><summary>Why this edit?</summary>' +
            (edit.feature ? '<span class="label">Release feature</span><div class="quote feat"></div>' : "") +
            (edit.sourceQuote ? '<span class="label">Current article said</span><div class="quote src"></div>' : "") +
            (edit.releaseEvidence ? '<span class="label">Release notes say</span><div class="quote rel"></div>' : "") + "</details>" : "") +
          '<div class="edit-actions"><button type="button" class="a">Approve</button><button type="button" class="d">Deny</button><textarea class="note" rows="1" placeholder="Optional note (e.g. why you denied it)"></textarea></div>';
        row.querySelector(".instr").textContent = edit.instruction || "Proposed edit";
        if (edit.proposedText) { row.querySelector(".proposed").innerHTML = esc(edit.proposedText).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"); }
        if (edit.feature) { row.querySelector(".feat").textContent = edit.feature; }
        if (edit.sourceQuote) { row.querySelector(".src").textContent = edit.sourceQuote; }
        if (edit.releaseEvidence) { row.querySelector(".rel").textContent = edit.releaseEvidence; }
        var note = row.querySelector(".note");
        note.value = state.notes[edit.id] || "";
        note.addEventListener("input", function () { state.notes[edit.id] = note.value; save(); });
        note.addEventListener("focus", function () { select(idx, false); });
        row.querySelector(".a").addEventListener("click", function () { select(idx, false); decide("approved", false); });
        row.querySelector(".d").addEventListener("click", function () { select(idx, false); decide("denied", false); });
        row.addEventListener("click", function (e) { if (e.target === row || e.target.classList.contains("instr")) { select(idx, false); } });
        card.appendChild(row);
      });

      var diff = document.createElement("div");
      diff.className = "diff";
      diff.innerHTML = '<div class="tabs"><button type="button" data-v="diff" class="on">What changed</button><button type="button" data-v="after">After (as published)</button><button type="button" data-v="before">Before</button></div><div class="pane text"></div>';
      var pane = diff.querySelector(".pane");
      var views = {
        diff: function () { pane.className = "pane text"; pane.innerHTML = wordDiff(textOf(change.before), textOf(change.after)); },
        after: function () { pane.className = "pane article"; pane.innerHTML = sanitize(change.after); },
        before: function () { pane.className = "pane article"; pane.innerHTML = sanitize(change.before); },
      };
      diff.querySelectorAll(".tabs button").forEach(function (btn) {
        btn.addEventListener("click", function () {
          diff.querySelectorAll(".tabs button").forEach(function (b) { b.classList.toggle("on", b === btn); });
          views[btn.getAttribute("data-v")]();
        });
      });
      views.diff();
      card.appendChild(diff);
      host.appendChild(card);
    });
  }

  function paint() {
    var ok = 0, no = 0;
    steps.forEach(function (s, k) {
      var v = decisionOf(s.edit);
      if (v === "approved") { ok++; } else if (v === "denied") { no++; }
      var row = $("edit-" + s.edit.id);
      row.classList.toggle("approved", v === "approved");
      row.classList.toggle("denied", v === "denied");
      row.classList.toggle("current", k === current);
      var badge = row.querySelector(".badge");
      badge.className = "badge " + (v === "pending" ? "" : v);
      badge.textContent = v === "approved" ? "Approved" : v === "denied" ? "Denied" : "Needs a decision";
      row.querySelector(".a").classList.toggle("on", v === "approved");
      row.querySelector(".d").classList.toggle("on", v === "denied");
      var dot = $("steps").children[k];
      dot.className = "step" + (v === "pending" ? "" : " " + v) + (k === current ? " current" : "");
    });
    var left = steps.length - ok - no;
    $("tally").textContent = ok + " approved · " + no + " denied" + (left ? " · " + left + " left" : "");
    $("count").textContent = steps.length ? (current + 1) + " / " + steps.length : "0";
    $("prev").disabled = current <= 0;
    $("next").disabled = current >= steps.length - 1;
    var cur = steps[current] ? decisionOf(steps[current].edit) : "pending";
    $("approve").classList.toggle("on", cur === "approved");
    $("deny").classList.toggle("on", cur === "denied");
    renderExport(left);
  }

  function select(i, scroll) {
    if (i < 0 || i >= steps.length) { return; }
    current = i;
    paint();
    if (scroll) { $("edit-" + steps[i].edit.id).scrollIntoView({ behavior: "smooth", block: "start" }); }
  }

  function decide(verdict, advance) {
    var edit = steps[current] && steps[current].edit;
    if (!edit) { return; }
    state.decisions[edit.id] = decisionOf(edit) === verdict ? "pending" : verdict;
    save();
    paint();
    var decided = state.decisions[edit.id] !== "pending";
    if (advance && decided && current < steps.length - 1) {
      setTimeout(function () { select(current + 1, true); }, 220);
    }
    // Deciding the last edit (once nothing is left undecided) goes straight to the submit section.
    if (decided && current === steps.length - 1 && steps.every(function (x) { return decisionOf(x.edit) !== "pending"; })) {
      setTimeout(goToSubmit, 220);
    }
  }

  function goToSubmit() {
    $("export").scrollIntoView({ behavior: "smooth", block: "start" });
    setTimeout(function () { try { $("reviewer").focus({ preventScroll: true }); } catch (e) {} }, 500);
  }

  function renderExport(left) {
    $("locked").hidden = left === 0;
    $("ready").hidden = left !== 0;
    $("left").textContent = left ? left + " edit" + (left === 1 ? "" : "s") + " still need" + (left === 1 ? "s" : "") + " a decision." : "";
    if (left !== 0) { return; }
    var result = buildResult();
    var ul = $("summary");
    ul.innerHTML = "";
    steps.forEach(function (s, k) {
      var v = decisionOf(s.edit), li = document.createElement("li");
      li.innerHTML = '<span class="' + (v === "approved" ? "ok" : "no") + '">' + (v === "approved" ? "✓ Approved" : "✗ Denied") + "</span> — ";
      li.appendChild(document.createTextNode("Edit " + (k + 1) + " (" + s.change.section + "): " + (s.edit.instruction || "")));
      ul.appendChild(li);
    });
    var manual = $("manual"), problems = [];
    result.partial.forEach(function (c) { problems.push("“" + c.section + "”: some edits approved and some denied. This section stays as it was originally; the Help Center team will apply only the approved wording by hand."); });
    result.conflicts.forEach(function (c) { problems.push("“" + c.section + "”: overlaps another section that was denied, so it could not be applied automatically. The Help Center team will apply it by hand."); });
    manual.hidden = !problems.length;
    manual.innerHTML = problems.length ? "<b>Needs a manual touch:</b><ul>" + problems.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ul>" : "";
    $("final-preview").innerHTML = sanitize(result.html);
  }

  function decisionsPayload(result) {
    return {
      kind: "auto-doc-pilot-review",
      version: 1,
      slug: DATA.slug,
      articleId: DATA.articleId,
      articleTitle: DATA.articleTitle,
      release: DATA.release,
      generatedAt: DATA.generatedAt,
      reviewedAt: new Date().toISOString(),
      reviewer: $("reviewer").value.trim(),
      overallComment: $("overall").value.trim(),
      edits: steps.map(function (s) { return { id: s.edit.id, section: s.change.section, feature: s.edit.feature || "", instruction: s.edit.instruction, proposedText: s.edit.proposedText, decision: decisionOf(s.edit), note: (state.notes[s.edit.id] || "").trim() }; }),
      needsManualEdit: result.partial.concat(result.conflicts).map(function (c) { return c.section; }),
    };
  }

  function reviewedFile() {
    var result = buildResult(), info = decisionsPayload(result);
    var rows = info.edits.map(function (e, k) {
      return "<tr><td>" + (k + 1) + "</td><td>" + esc(e.section) + "</td><td>" + esc(e.instruction) + "</td><td><b style=\"color:" + (e.decision === "approved" ? "#1E8A5A" : "#C2362B") + "\">" + (e.decision === "approved" ? "Approved" : "Denied") + "</b></td><td>" + esc(e.note) + "</td></tr>";
    }).join("");
    var manualHtml = info.needsManualEdit.length ? "<h2>Needs a manual edit</h2><ul>" + result.partial.concat(result.conflicts).map(function (c) {
      return "<li><b>" + esc(c.section) + "</b><ul>" + c.edits.filter(function (e) { return decisionOf(e) === "approved"; }).map(function (e) { return "<li>Approved: " + esc(e.instruction) + (e.proposedText ? "<br><i>" + esc(e.proposedText) + "</i>" : "") + "</li>"; }).join("") + "</ul></li>";
    }).join("") + "</ul>" : "";
    var json = JSON.stringify(info).replace(/</g, "\\u003c");
    return "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>Reviewed: " + esc(DATA.articleTitle) + "</title>" +
      "<style>body{font:15px/1.5 system-ui,sans-serif;color:#415271;max-width:900px;margin:24px auto;padding:0 16px}h1,h2{color:#263456}table{border-collapse:collapse;width:100%}td,th{border:1px solid #E1E5EC;padding:6px 8px;text-align:left;vertical-align:top}#approved-article-body{border:1px solid #E1E5EC;border-radius:8px;padding:12px 16px}</style></head><body>" +
      "<h1>Reviewed: " + esc(DATA.articleTitle) + "</h1>" +
      "<p>Reviewer: <b>" + esc(info.reviewer || "(not given)") + "</b> · Reviewed " + esc(new Date(info.reviewedAt).toLocaleString()) + (DATA.release ? " · " + esc(DATA.release) : "") + "</p>" +
      (info.overallComment ? "<p><b>Comments:</b> " + esc(info.overallComment) + "</p>" : "") +
      "<h2>Decisions</h2><table><tr><th>#</th><th>Section</th><th>Edit</th><th>Decision</th><th>Note</th></tr>" + rows + "</table>" + manualHtml +
      "<h2>Article HTML with only the approved edits</h2><p>Paste the contents of the box below into the Zendesk source-code editor for this article.</p>" +
      "<!-- APPROVED ARTICLE BODY START -->\n<div id=\"approved-article-body\">" + result.html + "</div>\n<!-- APPROVED ARTICLE BODY END -->" +
      "<script type=\"application/json\" id=\"review-decisions\">" + json + "<\/script></body></html>\n";
  }

  function download() {
    var blob = new Blob([reviewedFile()], { type: "text/html" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = DATA.slug + "-reviewed.html";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // Sends the decision to Drop as a survey answer. Drop records it with the viewer's
  // name and shows it on the Droplet's State tab, and the owner gets an in-app
  // "state changed" notification (Drop's default). Resubmitting replaces the earlier answer.
  function submitDecision() {
    var status = $("submit-status"), btn = $("submit");
    function say(text, kind) { status.hidden = false; status.className = "submit-status " + (kind || ""); status.textContent = text; }
    if (typeof Drop === "undefined" || !Drop.survey || !Drop.ready) {
      say("Submitting isn't available when this page is opened outside Drop. Use Download reviewed HTML and send the file back instead.", "bad");
      return;
    }
    var result = buildResult(), info = decisionsPayload(result);
    var approved = info.edits.filter(function (e) { return e.decision === "approved"; });
    var denied = info.edits.filter(function (e) { return e.decision === "denied"; });
    var answer = {
      article: DATA.articleTitle,
      release: DATA.release || "",
      reviewer: info.reviewer,
      approved: approved.length,
      denied: denied.length,
      deniedEdits: denied.map(function (e) { return e.section + ": " + e.instruction + (e.note ? " (note: " + e.note + ")" : ""); }).join("\n"),
      comments: info.overallComment,
      needsManualEdit: info.needsManualEdit.join(", "),
      decisions: JSON.stringify(info),
    };
    btn.disabled = true;
    say("Submitting…");
    Promise.resolve(Drop.ready).then(function () { return Drop.survey.submit("review-decision", answer); }).then(function () {
      state.submittedAt = new Date().toISOString(); save();
      btn.disabled = false; btn.textContent = "Resubmit your decision";
      say("Submitted — " + approved.length + " approved, " + denied.length + " denied. The Help Center team can see your decision in Drop. You can change a decision and resubmit; the newest one replaces it.", "ok");
    }).catch(function (err) {
      btn.disabled = false;
      say("Couldn't submit: " + ((err && err.message) || "unknown error") + ". Use Download reviewed HTML and send the file back instead.", "bad");
    });
  }

  function copyHtml() {
    var text = buildResult().html;
    function done() { $("copied").hidden = false; setTimeout(function () { $("copied").hidden = true; }, 1800); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else { fallback(); }
    function fallback() {
      var t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select();
      try { if (document.execCommand("copy")) { done(); } } catch (e) {}
      t.remove();
    }
  }

  // Header and meta
  var meta = [];
  if (DATA.articleUrl) { meta.push('<a href="' + esc(DATA.articleUrl) + '" target="_blank" rel="noopener">Open the live article</a>'); }
  meta.push(steps.length + " proposed edit" + (steps.length === 1 ? "" : "s") + " in " + DATA.changes.length + " section" + (DATA.changes.length === 1 ? "" : "s"));
  meta.push("Prepared " + new Date(DATA.generatedAt).toLocaleString());
  $("meta").innerHTML = meta.join(" · ");

  steps.forEach(function (s, k) {
    var dot = document.createElement("button");
    dot.type = "button"; dot.className = "step";
    dot.title = "Edit " + (k + 1) + ": " + s.change.section;
    dot.setAttribute("aria-label", "Go to edit " + (k + 1) + " of " + steps.length);
    dot.addEventListener("click", function () { select(k, true); });
    $("steps").appendChild(dot);
  });

  renderChanges();
  $("reviewer").value = state.reviewer || "";
  $("overall").value = state.overall || "";
  if (state.submittedAt) { $("submit").textContent = "Resubmit your decision"; }
  $("reviewer").addEventListener("input", function () { state.reviewer = $("reviewer").value; save(); });
  $("overall").addEventListener("input", function () { state.overall = $("overall").value; save(); });
  $("approve").addEventListener("click", function () { decide("approved", true); });
  $("deny").addEventListener("click", function () { decide("denied", true); });
  $("prev").addEventListener("click", function () { select(current - 1, true); });
  $("next").addEventListener("click", function () { select(current + 1, true); });
  $("finish").addEventListener("click", goToSubmit);
  $("submit").addEventListener("click", submitDecision);
  $("download").addEventListener("click", download);
  $("copy").addEventListener("click", copyHtml);
  document.addEventListener("keydown", function (e) {
    if (e.altKey || e.ctrlKey || e.metaKey) { return; }
    var t = e.target; if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) { return; }
    if (e.key === "ArrowRight") { e.preventDefault(); select(current + 1, true); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); select(current - 1, true); }
    else if (e.key === "a" || e.key === "A") { decide("approved", true); }
    else if (e.key === "d" || e.key === "D") { decide("denied", true); }
  });
  if (!steps.length) { $("changes").innerHTML = '<p class="intro">No edits were recorded for this article.</p>'; }
  paint();
})();
`;
