#!/usr/bin/env node
/**
 * Turns product-manager review files into lessons the release scan reads.
 *
 * A PM opens a review Drop, approves/denies each edit, and sends back
 * "<slug>-reviewed.html". Each DENIED edit becomes:
 *   - a rule in config/product-context.json  (read by every per-article check)
 *   - a negative example in config/training-examples.json (read by the first,
 *     release-wide matching step)
 * Both files are read fresh on every scan — no restart needed.
 *
 * Usage:
 *   node scripts/learn-from-pm-reviews.js path/to/*-reviewed.html          # preview only
 *   node scripts/learn-from-pm-reviews.js path/to/*-reviewed.html --apply  # write the lessons
 *
 * Re-running on the same file never adds the same lesson twice.
 */

import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const files = args.filter((arg) => !arg.startsWith("--"));

if (!files.length) {
  console.log("Usage: node scripts/learn-from-pm-reviews.js <reviewed.html> [more files] [--apply]");
  process.exit(1);
}

const CONTEXT_PATH = path.join(process.cwd(), "config", "product-context.json");
const EXAMPLES_PATH = path.join(process.cwd(), "config", "training-examples.json");

export function readReviewFile(file) {
  const html = fs.readFileSync(file, "utf8");
  const match = html.match(/<script type="application\/json" id="review-decisions">([\s\S]*?)<\/script>/);
  if (!match) throw new Error(`${file} is not an Auto Doc Pilot review file (no decisions block found).`);
  const data = JSON.parse(match[1]);
  if (data.kind !== "auto-doc-pilot-review") throw new Error(`${file} has an unexpected format.`);
  return data;
}

export function lessonsFromReview(review) {
  const release = String(review.release || "").replace(/^release\s+/i, "") || "unknown";
  return (review.edits || [])
    .filter((edit) => edit.decision === "denied")
    .map((edit) => {
      const feature = edit.feature || "(feature not recorded)";
      const note = String(edit.note || "").trim();
      const alternative = String(edit.alternative || "").trim();
      const why = (note || "The product manager denied this edit during review (no note given).") + (alternative ? ` Preferred instead: "${alternative}".` : "");
      return {
        rule: `PM review, Release ${release}: an edit to "${review.articleTitle}" (section "${edit.section}") based on the release feature "${feature}" was denied. Reason: ${why} Do not propose this kind of edit to this article unless the release notes explicitly describe a change to what this article documents.`,
        example: {
          releaseVersion: release,
          releaseFeature: feature,
          incorrectlyFlaggedArticle: review.articleTitle,
          whyItWasWrong: `${why} (Denied by ${review.reviewer || "a product manager"} in a review Drop; proposed edit: ${edit.instruction})`,
          lesson: `Do not link "${feature}" to "${review.articleTitle}" (section "${edit.section}") unless the release notes explicitly change what that section documents.`,
          source: `pm-review:${review.slug}:${edit.id}`,
        },
      };
    });
}

const lessons = [];
for (const file of files) {
  try {
    const review = readReviewFile(file);
    const found = lessonsFromReview(review);
    const total = (review.edits || []).length;
    console.log(`📄 ${path.basename(file)} — "${review.articleTitle}": ${total - found.length} approved, ${found.length} denied (reviewer: ${review.reviewer || "not given"})`);
    lessons.push(...found);
  } catch (err) {
    console.error(`⚠️  ${err.message}`);
  }
}

if (!lessons.length) {
  console.log("\nNo denied edits found — nothing to learn.");
  process.exit(0);
}

const context = JSON.parse(fs.readFileSync(CONTEXT_PATH, "utf8"));
const examples = JSON.parse(fs.readFileSync(EXAMPLES_PATH, "utf8"));
context.releaseToDocRules = context.releaseToDocRules || [];
examples.negativeExamples = examples.negativeExamples || [];

const existingSources = new Set(examples.negativeExamples.map((example) => example.source).filter(Boolean));
const fresh = lessons.filter((lesson) => !existingSources.has(lesson.example.source) && !context.releaseToDocRules.includes(lesson.rule));

console.log(`\n${fresh.length} new lesson${fresh.length === 1 ? "" : "s"}${lessons.length - fresh.length ? ` (${lessons.length - fresh.length} already recorded)` : ""}:`);
fresh.forEach((lesson, index) => console.log(`\n${index + 1}. ${lesson.rule}`));

if (!fresh.length) process.exit(0);
if (!apply) {
  console.log("\nPreview only. Re-run with --apply to save these lessons.");
  process.exit(0);
}

for (const lesson of fresh) {
  context.releaseToDocRules.push(lesson.rule);
  examples.negativeExamples.push(lesson.example);
}
examples.lastUpdated = new Date().toISOString().slice(0, 10);
fs.writeFileSync(CONTEXT_PATH, `${JSON.stringify(context, null, 2)}\n`);
fs.writeFileSync(EXAMPLES_PATH, `${JSON.stringify(examples, null, 2)}\n`);
console.log(`\n✅ Saved ${fresh.length} lesson${fresh.length === 1 ? "" : "s"} to config/product-context.json and config/training-examples.json.`);
