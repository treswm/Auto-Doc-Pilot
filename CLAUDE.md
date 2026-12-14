# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development (React frontend + Express API concurrently)
npm run dev

# Build React app
npm run build

# Run API server only (port 3001)
npm run server

# Run workflow scheduler immediately (for testing)
npm run run:now

# Run scheduler in test mode (5-minute intervals)
npm run start:test

# Run scheduler in production mode (Monday 9am schedule)
npm start

# Sync Help Center sections from Zendesk
npm run sync:sections
```

No test runner is configured — there are utility scripts in `scripts/` for manual API testing (e.g. `node scripts/test-zendesk-api.js`).

## Architecture

This is a full-stack Node.js + React app that automates Help Center documentation workflows. The codebase is split into three layers:

**Frontend** (`src/`) — Vite + React 19 dashboard with three tabs, one per workflow phase. `App.jsx` is the shell; each tab (`TranslationTab`, `OutdatedTab`, `ReleasesTab`) calls the scanner API and renders results. The Vite dev server proxies `/api` requests to `localhost:3001`.

**API Server** (`server.js` + `api/`) — Express on port 3001. Routes in `api/` handle authentication, article operations, approval voting, and scanner invocations. `middleware/requireAuth.js` guards all protected routes using express-session. Auth is email-based: if the email matches `config/approvers.json`, role is `admin`; otherwise `viewer`.

**Workflow Scheduler** (`scheduler.js` + `lib/`) — Node process that orchestrates automated workflows. Entry point is `scheduler.js`, which uses `node-schedule` to trigger `lib/workflow.js`. The workflow pipeline: scan Zendesk articles → post to Slack for approval → wait for admin vote → translate via OpenAI → write CSV audit log. Approval state persists to `config/approval_state.json`.

**Chunking + Article Processing** (`lib/article-processor.js` + `run_next_5_sections.js`) — Shared HTML utilities now support both release analysis and translation. `htmlToText()` converts Zendesk article HTML into readable plain text for AI analysis, and `chunkHtml()` performs structure-aware HTML chunking on block boundaries so oversized articles can be translated in multiple passes instead of being skipped outright.

### Three Workflow Phases

| Phase | Trigger | What it does |
|---|---|---|
| 1: Translation | Weekly (Monday 9am) | Finds articles edited in last 7 days, routes through Slack approval, translates to French-Canadian via OpenAI |
| 2: Outdated | Bi-weekly | Flags articles not updated in 90+ days for review |
| 3: Releases | Manual | Identifies articles affected by product releases |

Each phase has a scanner endpoint in `api/scanners.js`, a corresponding function in `lib/zendesk-api.js`, and a React tab in `src/pages/`.

### Manual Mode (OpenAI Quota Workaround)

When the OpenAI API quota is exhausted, the Releases tab has a **Manual Mode** toggle that replaces AI calls with copy/paste prompts. The user runs the prompts in their [Hi Marley ChatGPT project](https://chatgpt.com/g/g-p-69e7c1e796988191b20675b622f6a535-help-center-article-writer/project) and pastes responses back. The final output — article cards with proposed edits — is identical to the normal flow.

#### Step-by-Step Instructions

**SETUP:**
1. In the Releases tab, toggle **"Manual Mode"** ON (look for the toggle in the header)
2. Upload or paste your release notes (text, PDF, or URL) as normal
3. Click the blue button to proceed

**STEP 1 — Identify Features Affected:**
4. Click **"Copy Prompt for ChatGPT"** (or **"Copy Full Prompt"** if not using Hi Marley project)
5. Open [Hi Marley ChatGPT project](https://chatgpt.com/g/g-p-69e7c1e796988191b20675b622f6a535-help-center-article-writer/project) or ChatGPT.com
6. **Start a new conversation** (do not reuse an old one)
7. Paste the prompt and wait for ChatGPT's response (JSON format)
8. Copy the entire JSON response
9. Paste into the **"Paste ChatGPT Response"** box under Step 1
10. Click **"Continue"**

**STEP 2 — Analyze Articles (Automatically Found):**
11. App automatically searches Zendesk and fetches article content for detected features
12. A new prompt appears: **"Copy Prompt for ChatGPT"** or **"Copy Full Prompt"**
13. **Start a new ChatGPT conversation** (critical — do not continue Step 1 conversation)
14. Paste the prompt and wait for the JSON array response
15. Copy the entire JSON array response
16. Paste into the **"Paste ChatGPT Response"** box
17. Click **"Show Results"**

**STEP 2 SPECIAL CASE — Missing Articles (Truncation Handling):**

If ChatGPT's response is incomplete and you see an amber warning like **"⚠️ 3 article(s) missing from analysis"**, this means ChatGPT ran out of context mid-response and didn't analyze some articles. The app detected this automatically.

18. Under the "Missing articles" section, you'll see a new prompt generated for only those articles
19. Repeat STEP 2 in a fresh ChatGPT conversation: paste prompt → get response → paste back
20. Click **"Merge Results"** to combine the follow-up analysis with Step 2 results
21. Click **"Show Results"** to see the final merged output

Alternatively, click **"Skip (show partial results only)"** to proceed with incomplete results and analyze the missing articles manually later.

**END:**
22. Review proposed article edits in the results panel
23. Use **"Copy All to Clipboard"**, **"Download PDF"**, or other export options as normal
24. Results are identical whether you used Manual Mode or API calls

#### Critical Notes

- **Step 2 is always a new thread.** Continuing the Step 1 conversation causes ChatGPT to misinterpret the batch analysis as continued documentation writing and will return full articles instead of JSON.
- **Missing articles are detected automatically.** If ChatGPT truncates in Step 2, you'll see an amber warning. The app generates a follow-up prompt for only the missing articles — no extra prompts to write yourself.
- **Context window management:** Each article is truncated to 8000 characters in the batch prompt. Step 2 typically sends 10–20 articles. If truncation occurs and you see the missing articles warning, the follow-up prompt includes only those articles, which are smaller and fit easily.
- **Copy buttons:** Step 2 has two options:
  - **"Copy Message for ChatGPT Project"** — user message only (project has system instructions). Use this for Hi Marley project.
  - **"Copy Full Prompt (no project)"** — full prompt with system instructions. Use for plain ChatGPT without a trained project.

#### Manual Mode JSON Formats

**Step 1 Response (paste into "Paste ChatGPT Response"):**
```json
{
  "featureChanges": ["Section Header: Feature A", "Feature B"],
  "recommendedArticles": [
    { 
      "title": "Article Title",
      "action": "update_existing",
      "reason": "Why this article needs updating",
      "relatedFeatures": ["Section Header: Feature A"],
      "searchQueries": ["relevant query 1", "relevant query 2"]
    }
  ],
  "searchQueries": ["relevant query 1", "relevant query 2"]
}
```

Note: `featureChanges` entries should use the full release notes section title (including parent header if any). `relatedFeatures` in each recommendation must exactly match the strings used in `featureChanges`. The per-recommendation `searchQueries` are which queries were used to find articles for that specific recommendation.

**Step 2 Response (paste into "Paste ChatGPT Response"):**
```json
[
  {
    "articleId": 12345678,
    "alreadyCovered": false,
    "affectedSections": "Inbox Configuration",
    "specificImpact": "This section now includes the new notification option 'Dismiss for Myself'",
    "proposedCopy": [
      {
        "section": "Inbox Configuration",
        "changeType": "update_text",
        "instruction": "Add the new notification option to the list in the third paragraph",
        "proposedText": "You can now dismiss notifications for yourself only (Dismiss for Myself), snooze them, or mark them as No Response Needed."
      }
    ],
    "screenshotsToUpdate": [
      {
        "section": "Inbox Configuration",
        "filename": "notification-options.png",
        "reason": "The screenshot shows outdated notification options; add 'Dismiss for Myself' to the dropdown"
      }
    ]
  }
]
```

**Include every article in Step 2** — even ones where `alreadyCovered: true`. Articles flagged `alreadyCovered: true` are filtered out by the app before results display.

**For the Step 2 follow-up prompt** (only sent if missing articles detected): Use the exact same JSON array format. Paste each article object back as a JSON array, even if it's just 2–3 articles.

#### API Endpoints (Manual Mode Only)

| Endpoint | Purpose |
|---|---|
| `GET /api/release-notes/manual-prompt` | Returns Step 1 prompt |
| `POST /api/release-notes/manual-import` | Accepts Step 1 JSON response; stores in session |
| `GET /api/scanners/manual-article-prompt` | Runs Zendesk search, fetches content, returns Step 2 batch prompt; caches articles in session |
| `POST /api/scanners/manual-article-import` | Accepts Step 2 JSON array; detects missing articles; stores in session |
| `GET /api/scanners/manual-article-followup-prompt` | Generates follow-up prompt for articles missing from Step 2 (triggered automatically when missing detected) |
| `POST /api/scanners/manual-article-followup-import` | Accepts follow-up JSON array; merges with Step 2 results |

#### Implementation Details

The `buildBatchArticleMessages(articlesWithContent, releaseNotes)` helper in `api/scanners.js` generates the exact Step 2 prompt for both manual and auto modes, ensuring consistency. Both paths use the same system prompt, gates, and article formatting — only the delivery method differs (copy/paste vs. API).

When `/manual-article-import` receives the Step 2 response, it:
1. Extracts article IDs from the JSON array
2. Compares against `session.manualArticleCache` (articles that were sent to ChatGPT)
3. Detects missing articles by checking if returned IDs < cached count
4. Returns `missingArticles` in the response

If articles are missing, the frontend automatically:
1. Calls `/manual-article-followup-prompt` to generate a follow-up prompt
2. Shows the prompt and missing article list
3. Waits for user to paste the follow-up response
4. Calls `/manual-article-followup-import` to merge results

The PDF/CSV export endpoints (`/api/scanners/export-full-pdf`, `/api/scanners/export-results`) read from `req.session.lastSearchResults`, which `/manual-article-import` and `/manual-article-followup-import` write to the same key as `/search-and-flag` — so exports work identically after a manual run, including after follow-up merges.

### Release Impact Notes

- `POST /api/release-notes/analyze-article-impact` analyzes each article as full plain text. It returns `alreadyCovered` (filter out), `specificImpact` (article-specific reason), `affectedSections`, and `proposedCopy` (exact suggested edits in Hi Marley's voice).
- After per-article analysis, `specificImpact` **overrides** the generic pre-match `reason` so every article in the results has a unique, accurate description rather than a copy of the same recommendation.
- `api/scanners.js` `search-and-flag` fetches section + category names from Zendesk at the start of each scan and passes them to `analyze-article-impact` as `articleSectionName` / `articleCategoryName`. This gives the AI explicit context (e.g. "Integrations > Contact API Actions") to make accurate relevance decisions without needing a hard-coded exclusion list.
- Release models: feature detection (`analyze-impact`), per-article analysis (`analyze-article-impact`), the second check and the section/new-article writer all default to `gpt-5.5`. Per-article analysis runs at `low` reasoning effort (it is called ~170 times a scan, and its "already covered" decisions get no second check); the others at `medium`. Keyword extraction (`gpt-4o-mini`) and related-link suggestions (`gpt-4o`) stay on cheaper models. `modelRequestSettings()` in `lib/release-feature-match.js` sends `max_completion_tokens` + `reasoning_effort` to gpt-5/o-series models and `temperature` + `max_tokens` to others, so any model name works in the env vars below. `OPENAI_MODEL` only affects translation.
- `analyze-article-impact` is called once per candidate article, so it goes through `lib/openai-retry.js`, which waits out OpenAI rate limits (429) and transient 5xx errors instead of failing the article. Errors come back as `{ error, code, retryable, fatal }`; a `fatal` error (no quota, bad key) stops the scan early.
- Articles that could not be analyzed are tracked as `analysisFailed`, **not** `alreadyCovered` — they appear in Scan Warnings (with OpenAI's actual error) and in the run log's `articlesFailedAnalysis`, and are never reported as "already covered".
- Release notes (Web App Releases, Mobile App Releases, New and Notable) are excluded from the scan by `lib/release-notes-filter.js`. Zendesk search can't exclude a section, so `searchExcludingReleaseNotes()` in `api/scanners.js` over-fetches 100 results per query, drops release notes, then applies the per-query limit — otherwise release notes crowd real articles out of the top results. If those sections are ever recreated, update the IDs in that file (a name-based fallback catches most cases).
- Two AI knowledge files accumulate learning over time — see **AI Learning & Context** section below.

### PM Review Drops (per-article)

- After `apply-existing-update` publishes an edit to an **existing** article, `lib/review-drop.js` builds a self-contained review page and publishes it with the Hi Marley `drop` CLI (`~/.drop/bin/drop`, must be installed and logged in). New-article drafts never get a Drop.
- `reviseArticleSections` records each revised section's exact before/after HTML (`changeLog`); the Drop shows one step per proposed edit with Approve/Deny, and exports the **original** article with only approved sections applied (a section with mixed decisions stays original and is flagged for a manual edit). The downloaded `<slug>-reviewed.html` holds the decisions table, the final body between `APPROVED ARTICLE BODY START/END` markers, and machine-readable JSON in `#review-decisions`.
- "Apply selected updates now" then publishes a master **review index Drop** (`POST /api/release-notes/review-drops-index`, slug `adp-<release>-reviews`): a table of article title | live article | review Drop, plus each submitted review (reviewer, counts, denied edits with suggested wording) and a Copy/Download of the approved HTML. It reads each article Drop's shared `review-result` value live (`state:read` capability), refreshing every minute. Rows merge across runs for the same release via `output/review-drops/<slug>.json`. Copies of all pages are saved in `output/review-drops/`.
- Slugs are `adp-<release>-<articleId>`, so re-running an article for the same release updates the same Drop. Drop failures never fail or undo the article update.
- Sharing: new Droplets are private to their owner, so each review Drop also gets one internal share link named "PM review" (Hi Marley sign-in only, never external). It is reused on re-runs and is the link shown in the app and the PDF. `REVIEW_DROP_SHARE=off` keeps Drops private.
- Space and tags: every review Drop and the review index go into the Drop Space `release-documentation-updates` (`REVIEW_DROP_SPACE=<slug>` to change, `off` for your personal workspace) and are tagged `auto-doc-pilot`, the release number ("Release 2.91" → `2-91`) and `adp-release-2-91`. Tags are only set when a Drop is deployed (no CLI command edits tags later), so retagging an existing Drop means redeploying it with `drop create <file> --slug <slug> --tag …`.
- Env: `REVIEW_DROPS=off` disables Drops entirely. `DROP_CLI` overrides the CLI path.

**Submitting a review:** the Drop page jumps to "Submit your decision" after the last edit is decided. Denying an edit opens a prompt, "Is there any alternative edit that should go here and/or different wording you'd prefer?", whose answer is saved as `alternative` on that edit. Submit (1) sends a `review-decision` survey answer via `Drop.survey.submit` (owner gets Drop's in-app "state changed" notification) and (2) writes `Drop.shared.set("review-result", …)` with the decisions, alternatives and the article HTML containing only the approved edits, which the index Drop reads. A page cannot post a Drop comment itself (the comments API blocks calls from the page). Download reviewed HTML still works as a fallback.

**Wording rule:** `lib/wording-rules.js` (`NO_HISTORY_RULE`) is in the analysis prompt, the section writer, and the new-article writer. Edits describe how the product works now and never mention a removed limit or past behavior. `findNewHistoryPhrases` checks the rewritten section and triggers one retry.

### Release Matching Accuracy

- **Focused features:** each candidate article is analyzed against only the release features it was matched to (every feature from any step-1 recommendation whose search queries found it — `matchedFeatures` in `search-and-flag`), plus the titles of the other features. `lib/release-feature-match.js` slices the release notes per feature. If none can be located, the full notes are used and the model is told to be especially strict.
- **Feature fit first:** the model must answer `documentsFeature` (does this article actually document the feature?) and give a `confidence` score; every proposed edit must name its `feature`. Article age is no longer sent to the model.
- **Code check:** `checkEditsMatchFeatures` rejects any edit whose feature wasn't matched to the article, or whose release quote isn't from that feature's text.
- **Second check:** flagged articles only get a separate skeptical review, with more reasoning than the first pass (`RELEASE_VERIFY_MODEL`, default `gpt-5.5` with `RELEASE_VERIFY_EFFORT=medium`; set `off` to disable). Its confidence is combined (lower of the two). If the second check errors, the suggestion is kept and the error logged.
- **Low confidence:** matches below `RELEASE_MIN_CONFIDENCE` (default 0.5) are held back and listed in the scan warnings, as are removals by the checks (also in the run log: `removedByChecks`, `heldBackLowConfidence`).
- **Learning from PMs:** `node scripts/learn-from-pm-reviews.js <file>-reviewed.html [--apply]` turns denied edits into product-context rules and negative training examples (preview without `--apply`; never duplicates).
- Manual Mode (`buildBatchArticleMessages`) still uses the older single-pass prompt.

### Applying Edits to Live Articles (section lookup)
`reviseArticleSections` (api/release-notes.js) finds each edit's target with `locateEditRange` in `lib/article-sections.js`:
- Reads `<h1>`–`<h6>` headings (many articles use `<h1>` for sections); empty spacer headings (`<h2> </h2>`) are ignored as boundaries.
- Heading match order: exact → same words ignoring punctuation → one contains the other → close word overlap (light stemming). Ambiguous matches return nothing.
- If the named section doesn't exist, the block containing the edit's exact `sourceQuote` is used. Inside a long section with sub-headings, the range narrows to the sub-part holding the quote.
- After the AI rewrites a section, `findDroppedContent` checks no existing sentence or image disappeared unless an edit's `sourceQuote` marked it for replacement. On a miss it retries once with the missing text listed, then stops with a message quoting what would have been deleted.
- The analysis prompt has a SCOPE RULE: changes that apply only to some customers/case types (e.g. Service only) must be added as a note, not by rewriting text that's still true for everyone else. (Release 2.91 "Org Settings" tripped the safety check this way.)
Tests: `test/article-sections.test.js`.

### Translation Tab

**Auto Mode** (when OpenAI quota available):
1. Select a section from the dropdown
2. Click **"🚀 Translate All Articles"**
3. App fetches all articles in that section and translates them via OpenAI API in one batch
4. Articles are truncated to 8000 characters to avoid context window overflow
5. Articles over 25,000 characters are chunked (headings, paragraphs, lists as boundaries) and translated in multiple passes
6. Results display translated article titles and counts
7. Click **"Upload Results"** to write all translations to Zendesk (fr-ca locale)
8. If you hit OpenAI quota mid-batch: app returns partial results + `quotaExceeded` flag; switch to Manual Mode to finish

**Manual Mode** (OpenAI quota exceeded or API unavailable):
1. Toggle **"Manual Mode: ON"** in header
2. Select a section and click **"📝 Generate ChatGPT Prompt"**
3. App fetches all articles and builds a batch translation prompt with glossary reference
4. Copy the prompt (or "Copy Full Prompt" if not using Hi Marley ChatGPT project)
5. Open [Hi Marley ChatGPT project](https://chatgpt.com/g/g-p-69e7c1e796988191b20675b622f6a535-help-center-article-writer/project) or ChatGPT.com in a new conversation
6. **Start a fresh conversation** (critical — do not reuse old threads)
7. Paste the prompt and wait for ChatGPT's JSON array response
8. Copy the entire JSON response (starts with `[`, ends with `]`)
9. Paste into **"Paste ChatGPT Response"** textarea in the app
10. Click **"Continue"** to validate and import the translations
11. Results display like auto mode; click **"Upload Results"** to write to Zendesk

**Key Notes**:
- Both modes produce identical results — user can switch between them at any point
- Glossary (145+ Hi Marley platform terms) is loaded automatically from `config/glossary.json`
- All translations use French-Canadian (fr-ca) conventions: "vous" (formal), space for thousands separator, comma for decimal
- Session state persists across API calls: articles are cached, results accumulate
- All endpoints require authentication via `requireAuth` middleware
- Manual mode JSON response is validated: checks for articleId, title, body in each object

**Endpoints**:
- `GET /api/translations/sections` — list all Help Center sections
- `GET /api/translations/auto-translate?sectionId=XXX` — translate articles via OpenAI
- `GET /api/translations/manual-prompt?sectionId=XXX` — generate ChatGPT prompt
- `POST /api/translations/manual-import` — parse ChatGPT response
- `POST /api/translations/upload-results` — upload translated articles to Zendesk

**Expected ChatGPT Response Format**:
```json
[
  {
    "articleId": 12345,
    "title": "Configuration de la boîte de réception",
    "body": "<p>Vous pouvez configurer votre boîte de réception...</p>"
  },
  {
    "articleId": 67890,
    "title": "Bases de la messagerie",
    "body": "<p>La messagerie dans Hi Marley...</p>"
  }
]
```

### Translation Notes

- `run_next_5_sections.js` still uses a simple single-call path for normal-sized articles.
- Articles over `25000` HTML characters now go through chunked translation instead of being automatically sent to manual review.
- Chunking is structural first: headings, paragraphs, lists, tables, and rows are preferred boundaries so translated fragments can be stitched back together with minimal HTML damage.
- Manual review is still used when a fragment cannot be reduced below the chunk limit cleanly enough.

### Key Integrations

- **Zendesk** — `lib/zendesk-api.js` wraps the Help Center API. OAuth token is stored in env as `ZENDESK_OAUTH_ACCESS_TOKEN`. Brand switching (staging/prod) is in `config/zendesk.js`. Staging brand ID: `49194539612563`.
- **Slack** — `lib/slack-integration.js` uses `@slack/bolt`. Posts approval messages; approvers respond via button clicks.
- **OpenAI** — Used in both translation and release analysis. `glossary.json` provides translation terminology. Release analysis uses `config/product-context.json` (product structure rules) and `config/training-examples.json` (few-shot examples) to improve recommendation accuracy over time — both are injected into every AI call.

### State & Data Storage

All runtime state is JSON files in `config/`:
- `approval_state.json` — current approval round (managed by `lib/approval-manager.js`)
- `audit_log.json` — historical audit trail
- `approvers.json` — list of authorized approvers
- `screenshot_state.json`, `sections_state.json` — cached Help Center metadata
- `training-examples.json` — few-shot examples for release impact analysis (see AI Learning & Context)
- `product-context.json` — growing product knowledge rules for release scanning (see AI Learning & Context)

Audit CSVs are written to `output/` (gitignored).

### AI Learning & Context

Auto Doc Pilot improves over time through two config files that are injected into every AI analysis call. Edit these directly to refine behaviour — no code changes needed.

#### `config/product-context.json`
Plain-English rules about Hi Marley's product structure and how release types map to documentation categories. Loaded by **both** `analyze-impact` (initial analysis) and `analyze-article-impact` (per-article relevance check).

```json
{
  "_description": "Plain-English rules injected into every analysis.",
  "releaseToDocRules": [
    "Inbox changes do NOT affect integration docs unless the release explicitly mentions API/webhook changes.",
    "Add new rules here as you learn them."
  ]
}
```

**When to add a rule:** Any time you notice a pattern in the scan output — articles being incorrectly included or excluded — add a rule here describing the correct behaviour. Keep rules specific and factual.

#### `config/training-examples.json`
Concrete before/after examples of past release→article decisions (few-shot learning). Each entry shows a release feature, the human decision (update existing vs. create new), the article, and why. Also contains `patterns.doNotMatch` signals — negative rules about common mistakes.

**When to add an example:** After reviewing a scan, if the AI got something noticeably right or wrong, add an example here capturing what the correct decision was and why. The more examples, the more accurate the recommendations.

Both files are read fresh on every analysis call — no server restart needed after editing them.

### Environment Variables

Required in `.env`:
```
ZENDESK_SUBDOMAIN
ZENDESK_OAUTH_ACCESS_TOKEN
ZENDESK_ENVIRONMENT          # "staging" or "production"
OPENAI_API_KEY
SLACK_BOT_TOKEN
SLACK_SIGNING_SECRET
SLACK_CHANNEL_ID
SCHEDULE_MODE                # "WEEKLY", "TEST_FREQUENT", or "MANUAL"
SESSION_SECRET
```

Optional:
```
RELEASE_IMPACT_MODEL         # model that finds release features + search queries (default "gpt-5.5")
RELEASE_IMPACT_EFFORT        # reasoning effort for it (default "medium")
RELEASE_ANALYSIS_MODEL       # model for per-article release analysis (default "gpt-5.5")
RELEASE_ANALYSIS_EFFORT      # reasoning effort for it (default "low")
RELEASE_DRAFT_MODEL          # model that rewrites article sections and drafts new articles (default "gpt-5.5")
RELEASE_DRAFT_EFFORT         # reasoning effort for it (default "medium")
RELEASE_VERIFY_MODEL         # stronger model for the second check on flagged articles (default "gpt-5.5"; "off" disables)
RELEASE_VERIFY_EFFORT        # reasoning effort for that check (default "medium")
RELEASE_MIN_CONFIDENCE       # hold back matches below this confidence (default 0.5)
```

### ES Modules

The project uses `"type": "module"` — all files use ESM (`import`/`export`), not CommonJS.
