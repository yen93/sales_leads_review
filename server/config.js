// Central config for the MAG Sales Hub site — reads credentials from the
// environment. On Cloud Run these come from Secret Manager / --set-env-vars.
// Locally they come from the shell or a .env you export before `npm run dev`.
//
// This site only needs two sources: Supabase (the lead tables + login-code
// store) and email (to send the passwordless sign-in codes). `hasSource(name)`
// lets each layer degrade gracefully when a credential is missing rather than
// hard-fail.

const env = process.env;

export const config = {
  supabase: {
    // Full Postgres connection string, e.g.
    // postgresql://postgres:<pw>@db.<ref>.supabase.co:5432/postgres
    dbUrl: env.SUPABASE_DB_URL || '',
    accessToken: env.SUPABASE_ACCESS_TOKEN || '',
    projectId: env.SUPABASE_PROJECT_ID || 'aivitcomiywiysrfwqxt',
  },
  email: {
    // Gmail (Google Workspace) account that sends the login-code emails, via
    // SMTP with an app password. When unset, the mailer logs codes to the
    // console instead (dev fallback) — see server/lib/mailer.js.
    gmailUser: env.GMAIL_USER || 'julienne@myadventuregroup.com.au',
    gmailAppPassword: env.GMAIL_APP_PASSWORD || '',
  },
  hunter: {
    // Hunter.io API key — powers the "Enrich" action on the Alternate Leads
    // queue (company + name → email lookup). When unset, enrichment is disabled
    // and the Enrich modal shows a "not configured" state. See
    // server/providers/hunter.js.
    apiKey: env.HUNTER_API_KEY || '',
  },
  google: {
    // OAuth (installed-app) client that READS Google Drive + Sheets AS
    // julienne@myadventuregroup.com.au (the requester has team access to the Leader
    // X campaign files). Powers the Leader X Batch Email Drafter's discovery half:
    // lists the campaign Drive folder and reads each cohort Sheet. Gmail DRAFT
    // creation is handled separately by the create-leaderx-draft edge function (see
    // `leaderxDraft` below), which holds James's Gmail token — so THIS token needs
    // only read scopes (consent once, as Julienne):
    //   https://www.googleapis.com/auth/drive.readonly
    //   https://www.googleapis.com/auth/spreadsheets.readonly
    // When any of the three is empty, folder listing shows a "not configured" state.
    oauthClientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
    oauthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    oauthRefreshToken: env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
  },
  leaderxDraft: {
    // Supabase edge function (create-leaderx-draft) that creates the Gmail DRAFT in
    // James's mailbox and labels it "Leader X to Action". It reuses the GMAIL_OAUTH_*
    // refresh token already saved as edge-function secrets (by
    // email_drafter_edge_function) on the SAME Supabase project — so James's Gmail
    // credential stays in Supabase and never reaches this Cloud Run service. We call
    // it with a shared-secret header (LEADERX_DRAFT_FN_TOKEN, matching the function's
    // own secret of the same name). When either is empty, drafting is "not configured".
    url: env.LEADERX_DRAFT_FN_URL || '',
    token: env.LEADERX_DRAFT_FN_TOKEN || '',
  },
};

export function hasSource(name) {
  switch (name) {
    case 'supabase':
      return Boolean(config.supabase.dbUrl);
    case 'email':
      return Boolean(config.email.gmailUser && config.email.gmailAppPassword);
    case 'hunter':
      return Boolean(config.hunter.apiKey);
    case 'google':
      return Boolean(
        config.google.oauthClientId &&
          config.google.oauthClientSecret &&
          config.google.oauthRefreshToken
      );
    case 'leaderxDraft':
      return Boolean(config.leaderxDraft.url && config.leaderxDraft.token);
    default:
      return false;
  }
}
