# Sales Leads Review

A standalone website that hosts the three sales **lead-review queues**, carved out
of the main MAG Metrics dashboard so the sales team has a focused place to review
and tag leads:

1. **Alternate Leads** (`alternate_leads.html`) — other contacts found at orgs we
   already work with. Tag each *Send intro* or *Skip*.
2. **Instagram Leads** (`insta_leads.html`) — AI-extracted speaker Instagram Story
   leads.
3. **Education Leads** (`education_leads.html`) — scraped org-level education
   prospects.

It is a self-contained full-stack app: its own Express server, the same
passwordless (email-code) sign-in and the same per-queue review permissions as
the dashboard, reading/writing the **same Supabase tables**. Tagging a lead here
is the same action as tagging it in the dashboard.

## Architecture

```
server/
  index.js                 Express app: health, auth routes, /api/sales/* lead routes, static public/
  auth.js                  JWT email-code auth (request-code / verify-code / me) + middleware
  users.js                 Allowed emails, roles, and canReview* per-queue permissions
  config.js                Env-driven config (Supabase + email)
  providers/supabase.js    Pooled Postgres (pg) access to the MAG Supabase project
  lib/loginCodes.js        Issue/verify the 6-digit login codes (stored in dashboard_login_codes)
  lib/mailer.js            Send login codes over Gmail SMTP (console fallback in dev)
  metrics/
    alternate-leads.js     getAlternateLeads / setAlternateLeadReview  (public.alternate_leads)
    insta-leads.js         getInstaLeads / setInstaLeadReview          (public.insta_stories)
    education-leads.js     getEducationLeads / setEducationLeadReview   (public.auto_found_educ_leads)
public/
  index.html               Auth-aware redirect (→ first queue or login)
  login.html               Email-code sign-in
  alternate_leads.html     The three review pages (full-width, left-rail nav)
  insta_leads.html
  education_leads.html
  app.js, app.css          Shared front-end shell/helpers (from the dashboard)
  vendor/chart.umd.min.js
```

### API

All lead routes require a Bearer token (`requireAuth`) and full access
(`requireFullAccess`); POST additionally checks the per-queue `canReview*`.

| Method | Path                                     | Purpose                         |
|--------|------------------------------------------|---------------------------------|
| GET    | `/api/health`                            | Health check                    |
| POST   | `/api/request-code`                      | Email a sign-in code            |
| POST   | `/api/verify-code`                       | Exchange code → JWT             |
| GET    | `/api/me`                                | Current user                    |
| GET    | `/api/sales/alternate-leads`             | List alternate leads            |
| POST   | `/api/sales/alternate-leads/:id/review`  | Tag `send` / `skip` / reset     |
| GET    | `/api/sales/insta-leads`                 | List Instagram leads            |
| POST   | `/api/sales/insta-leads/:id/review`      | Tag `send` / `skip` / reset     |
| GET    | `/api/sales/education-leads`             | List education leads            |
| POST   | `/api/sales/education-leads/:id/review`  | Tag `send` / `skip` / reset     |

## Run locally

```bash
npm install
cp .env.example .env   # fill in JWT_SECRET + SUPABASE_DB_URL (+ Gmail creds, optional)
npm run dev            # http://localhost:8080
```

Without `GMAIL_APP_PASSWORD`, login codes are printed to the server console
instead of emailed — handy for local sign-in.

## Deploy (Cloud Run)

See `deployment_script.txt`. Set `JWT_SECRET`, `SUPABASE_DB_URL`, `GMAIL_USER`
and `GMAIL_APP_PASSWORD` via Secret Manager / `--set-env-vars`.

## Relationship to the dashboard

The pages, shared shell (`app.js`/`app.css`), auth and lead data modules were
transferred from `../dashboard`. This site reads and writes the same Supabase
tables, so reviews stay in sync with the dashboard. Writes are in-place updates
(no truncate / reload).
