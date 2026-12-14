# Release Notes Scan Runbook

This guide starts the **automated** Release Notes scan: the local app reads the
release-notes article and Help Center candidates from Zendesk, then asks OpenAI
to identify documentation changes and draft evidence-backed suggestions. It
does not publish anything merely by running a scan.

Use [MANUAL_MODE_GUIDE.md](./MANUAL_MODE_GUIDE.md) only when the automated
OpenAI API flow is unavailable or exhausted. Manual Mode sends copied prompts
to ChatGPT in a browser; it is not the normal API-based scan described here.

## What you need before starting

- Node.js 18 or later (the project uses Node's built-in `fetch`).
- Access to this repository and permission to run it locally.
- A Zendesk account that can read the target Help Center. If you intend to
  create drafts or apply edits later, it also needs the appropriate Help Center
  write permissions.
- A Zendesk OAuth access token for this app (details below).
- An OpenAI **Platform API key** for a project with billing and access to the
  configured models (`gpt-5.5` by default; `gpt-4o` and `gpt-4o-mini` for a few small steps). A ChatGPT subscription alone is not
  an API key or API billing account.
- An email address in [config/approvers.json](./config/approvers.json). The
  local app rejects unknown email addresses at sign-in. Ask an existing admin
  to add you rather than changing that file casually.

## Credential model

The credentials stay on the computer running the server. The browser never
receives either secret.

```text
Browser → local server → Zendesk Help Center API
                      → OpenAI Chat Completions API
```

| Service | Runtime value | Why it is needed |
| --- | --- | --- |
| Zendesk | `ZENDESK_OAUTH_ACCESS_TOKEN` | Reads release notes, searches Help Center, and fetches candidate article bodies. |
| OpenAI | `OPENAI_API_KEY` | Analyzes the release and each candidate article. |

Keep `.env` local. It is intentionally ignored by Git, as are generated
reports and local Zendesk backups. Never paste its contents into chat, tickets,
or a commit.

## Configure Zendesk

The teammate-created **Zendesk API token is not the token the scan uses at
runtime**. This code sends `ZENDESK_OAUTH_ACCESS_TOKEN` as a Bearer token.
The API token can be used once, with a Zendesk OAuth client, to create that
runtime OAuth token.

### Option A: use an OAuth access token already supplied for this app

Create or update `.env` in the repository root with the following values. Use
the actual Zendesk subdomain, without `.zendesk.com`.

```dotenv
ZENDESK_SUBDOMAIN=your-subdomain
ZENDESK_OAUTH_ACCESS_TOKEN=paste-the-OAuth-access-token-here
ZENDESK_ENVIRONMENT=production
ZENDESK_PRODUCTION_BRAND_ID=360001112753
```

`ZENDESK_PRODUCTION_BRAND_ID` is optional if the target is this project's
current Hi Marley production brand. Set it explicitly for another brand so
searches are scoped correctly. The scan reads whatever subdomain and token you
configure; check both carefully before continuing.

### Option B: turn the teammate's API token into the required OAuth token

Use this only if the Zendesk administrator has also supplied or created the
numeric OAuth client ID for this application. Add these *temporary* values to
`.env` along with the subdomain:

```dotenv
ZENDESK_SUBDOMAIN=your-subdomain
ZENDESK_EMAIL=your-zendesk-admin-email@example.com
ZENDESK_API_TOKEN=the-newly-created-zendesk-api-token
ZENDESK_OAUTH_CLIENT_ID=the-numeric-oauth-client-id
ZENDESK_OAUTH_SCOPES=read,write
```

Then run:

```bash
node scripts/create-oauth-token.js
```

Copy the resulting `ZENDESK_OAUTH_ACCESS_TOKEN=...` line into `.env`. Verify
it, then remove `ZENDESK_API_TOKEN` from `.env` and ask the administrator to
revoke that bootstrap API token if it will not be needed again. Do not put the
API token in source control.

The OAuth client must be allowed to request `read,write`. `read` is enough for
the scan itself, but this project also supports creating unpublished drafts.
See [OAUTH_SETUP.md](./OAUTH_SETUP.md) for the repository's token-generation
notes.

### Verify Zendesk before running a release

From the repository root, run:

```bash
node scripts/test-zendesk-api.js
```

All three checks should report a successful HTTP status and show Help Center
sections. A `401` means the OAuth token is invalid, expired, for the wrong
subdomain, or lacks access. A `403` usually means the Zendesk user or OAuth
client lacks the needed Help Center permission.

## Configure OpenAI

### Create a new secret key

Open the [OpenAI Platform API keys page](https://platform.openai.com/api-keys)
and sign in to the OpenAI organization/project that will pay for this
automation's API usage. This is the **API Platform**, not the regular ChatGPT
website.

1. Confirm you are viewing the intended project. It needs active billing and
   access to `gpt-5.5`, the main model used by the release scanner
   (plus `gpt-4o` and `gpt-4o-mini` for small steps).
2. Select **Create new secret key** in the upper-right corner (the button
   highlighted in the screenshot).
3. Give it a clear, local-use name, for example
   `help-center-edit-automation-local-jane`. Do not call it a generic name such
   as `test`.
4. Leave the key's permissions at **All** unless your organization's OpenAI
   administrator has a restricted-key policy. This project calls the Chat
   Completions API; do not create an organization **Admin API key** for this
   purpose.
5. Select **Create secret key**.
6. Copy the complete value immediately. The full secret is displayed only at
   creation time; the API-keys page will show only a redacted version later.
   Do not put it in Slack, email, a ticket, or a shared document.

### Put the secret in this project

In the repository root, open the existing `.env` file. Add or replace exactly
one line, substituting the value copied in the previous step:

```dotenv
OPENAI_API_KEY=sk-your-platform-api-key
```

Save the file, then stop and restart the local app so it loads the new value:

```bash
npm run dev
```

If the app was already running, press `Ctrl+C` in its terminal first, then run
the command again. Do not surround the key with quotes, add it to a frontend
file, or add it to `.gitignore` exceptions. `.env` is already ignored by Git.
The server reads `OPENAI_API_KEY` and sends it only in server-to-OpenAI API
requests.

### May a newcomer use the existing OpenAI key?

Yes, technically, if it is an existing **Platform API key** that the team is
authorized to share, belongs to the intended OpenAI project, has billing and
model access, and has enough rate/quota capacity. The application does not
require a one-key-per-person setup.

Operationally, a dedicated service-account/project key is the better choice:
it limits blast radius, keeps ownership clear, and makes it possible to revoke
access without affecting another person's work. Do not reuse a personal key
without its owner's approval, and do not use a ChatGPT web-session credential
or assume a ChatGPT Plus/Business seat covers API usage.

If OpenAI returns `401` or `403`, replace or authorize the API key. If it
returns `insufficient_quota`, add API billing/credits or use a project with
available quota. The per-article portion is deliberately sequential and
retries temporary rate limits, so a larger release can take several minutes.

## Install and start the app

```bash
npm ci
npm run dev
```

Keep that terminal open. The frontend runs at
`http://localhost:3000`; its API requests are proxied to the local server on
port 3001. If dependencies were previously installed, `npm run dev` is enough.

Open `http://localhost:3000`, enter the authorized email address, and select
the **Release Notes** tab. This login is an app-local authorization check; it
does not log you into Zendesk or OpenAI.

## Run the full automated release scan

1. Confirm **Manual Mode is off**. Manual Mode intentionally bypasses the
   OpenAI API and is not this workflow.
2. In **Release Notes**, select **Add Release Notes** (or **Edit Release**).
3. Enter a release label, such as `v2.86` or `2026-Q4 Release`.
4. Paste the URL of the **draft Zendesk release-notes article**. It must belong
   to the Zendesk instance configured in `.env`.
5. Select **Fetch & Analyze with AI**. The app will:
   - fetch the draft release-notes article from Zendesk and detect its images;
   - submit the release text to OpenAI to identify features and precise search
     terms;
   - search Zendesk for candidates, excluding historical release-note articles;
   - fetch each candidate article body from Zendesk;
   - send each candidate, its category/section context, and the release notes
     to OpenAI for an evidence-backed impact decision.
6. Wait for the progress banner to finish. Do not refresh, close the tab, or
   stop the server: the scan state is held in the local session.
7. Review the returned article cards. Treat results as recommendations, not
   automatic edits. Check the cited impacted section, proposed copy,
   screenshots flagged for review, and any **Scan Warnings**. Warnings mean
   results may be incomplete and should be resolved before relying on the run.
8. Download the PDF or CSV report if needed. Mark each reviewed item's status;
   only then use the explicit draft/apply actions if you want to create Zendesk
   drafts or update content. A scan alone makes no Zendesk writes.

## Troubleshooting checklist

| Symptom | What to check |
| --- | --- |
| `Not authenticated` / login fails | Use an email listed in [config/approvers.json](./config/approvers.json), then sign in again. |
| `Missing ZENDESK_OAUTH_ACCESS_TOKEN` | Add the OAuth access token to `.env`, not merely `ZENDESK_API_TOKEN`; restart the server. |
| Zendesk `401` | Confirm the subdomain and token belong together; regenerate/re-authorize the OAuth token if necessary. |
| Zendesk `403` | Ask the Zendesk administrator to verify Help Center and OAuth scopes/permissions. |
| `Missing OPENAI_API_KEY` | Add a valid Platform API key to `.env`, then restart `npm run dev`. |
| OpenAI quota or rate-limit warning | Confirm project billing and quota. Transient limits retry automatically; quota/auth errors require a credential or billing change. |
| Results are unexpectedly empty | Review the scan warnings and release text, then check the configured Zendesk brand/subdomain. The scanner intentionally filters historical release notes and articles already covering the change. |

## Safety boundary

The normal scan is read-only in Zendesk. Creating a draft or applying an
existing-article update is a separate, explicit UI action. Live existing
article updates are additionally restricted by the server to a local admin,
and the code creates backups before making that kind of write.
