# MAG Sales Hub

Standalone full-stack site hosting the three sales lead-review queues (Alternate,
Instagram, Education), carved out of `../dashboard`. Plain static HTML/JS in
`public/`, Express in `server/`, Supabase Postgres via `pg`. See `README.md` and
`as_built.txt` for the inventory. Small project: no `context/` tree yet; create one
if this file grows past ~400 lines.

## Architecture essentials
- `server/index.js` mounts auth (`/api/*`) and `/api/sales/*` (requireAuth +
  requireFullAccess), then serves `public/`.
- Lead data modules in `server/metrics/*-leads.js` return the raw leads; most KPI
  card counts are computed in the browser (`computeCards()` in each page), except
  Alternate Leads' Responded/Bounced which the server computes.
- `education_leads.html` has a top toggle: Manually Added Leads (default;
  tracker from `server/metrics/education-outreach.js`, no AI panel; reviewers can
  add leads via "Input new leads" (all 6 fields required) and edit/delete fresh
  ones in the "For dispatch" view) and Automation Scraped Leads (the review
  queue). Each section is an IIFE with namespaced ids.
- Pages share `public/app.js` (auth, fetch helpers, sortable table, sidebar).
  Sidebar groups: Outbound (3 queues) / Leader X (Batch Email Drafter).
- Leader X Batch Email Drafter: Drive folder -> Sheets -> Gmail DRAFTS (never
  sends) in james@'s mailbox under the "Leader X to Action" label. AUTH IS SPLIT:
  Drive/Sheets are READ as julienne@ (GOOGLE_OAUTH_*, readonly); the draft is
  created as james@ by the create-leaderx-draft Supabase edge function
  (supabase/functions/, project aivitcomiywiysrfwqxt), which reuses
  email_drafter's GMAIL_OAUTH_* secrets — so James never re-consents. The Express
  app calls it via LEADERX_DRAFT_FN_URL with the LEADERX_DRAFT_FN_TOKEN shared
  secret. The completion summary emails over the site SMTP (julienne@), not as
  James. Deep detail: `context/leaderx/batch-email-drafter.txt` (open it before
  working here; update it, not this file). The edge function is NOT in the Docker
  image / deploy_updates.txt — redeploy it separately via the Supabase MCP. Each
  created draft is also logged to public.leader_x_draft_log (feeds a planned
  post-approval batch sender). The live template is the ROOT email_draft.html;
  leader_x_batch_email_drafter/ is only the user's reference copy.
  Dockerfile must COPY any file read at runtime outside server/ and public/ (e.g.
  email_draft.html).
- Run: `npm install`, set env (`.env.example`), `npm run dev` (port 8080). Without
  GMAIL_APP_PASSWORD, login codes print to the server console.

## Always-apply rules
- **Never truncate. We only upsert in our syncs.** Never TRUNCATE/drop-reload/bulk
  DELETE; review writes are in-place UPDATE + review-log INSERT. The only DELETE is
  the single-row, user-initiated removal of a freshly hand-added lead in
  `manually_found_educ_leads` (guarded `status IS NULL AND thread_id IS NULL`).
- Shares Supabase tables with `../dashboard`; changes here affect the same data.
- Deploy: Cloud Run service `sales-leads-review` (australia-southeast1). The user
  runs `deploy_updates.txt` themselves; do not deploy unless asked. Env/secrets
  persist across redeploys.
- Secret NAMES only: JWT_SECRET, SUPABASE_DB_URL, GMAIL_USER, GMAIL_APP_PASSWORD,
  HUNTER_API_KEY, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
  GOOGLE_OAUTH_REFRESH_TOKEN (now julienne@'s Drive/Sheets-readonly token),
  LEADERX_DRAFT_FN_TOKEN (shared secret for the draft edge function; LEADERX_DRAFT_FN_URL
  is a plain env var, not a secret). Never write values into files. (HUNTER_API_KEY powers the
  Alternate Leads "Enrich" action; when unset, enrichment shows a not-configured
  state. The secret already exists in Secret Manager as hunter-io-api-key; it is
  wired onto the service with the ONE-TIME --update-secrets block in
  deploy_updates.txt, after which it persists like the other secrets.)
- Changes are made here only; the dashboard copy is not kept in sync unless asked.
- Prompts for tasks live in `prompt/*.txt`; the user points at them by path.
- Alternate Leads card definitions (For dispatch / Intro sent / Responded /
  Bounced) are specified in `as_built.txt`; `thread_id` is NOT a sent marker.
