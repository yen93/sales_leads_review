// Supabase Edge Function: create-leaderx-draft
//
// Creates a Gmail DRAFT (never sends) in James's mailbox and labels it
// "Leader X to Action". It runs AS james@ by reusing the SAME Gmail OAuth refresh
// token that email_drafter_edge_function already saved as edge-function secrets on
// this Supabase project (GMAIL_OAUTH_CLIENT_ID / _SECRET / _REFRESH_TOKEN). That
// granted scope (https://mail.google.com/ + gmail.modify) covers drafts.create,
// labels and messages.modify.
//
// Why a separate function (not the Cloud Run app calling Gmail directly): James's
// Gmail credential lives here in Supabase and is NOT readable from the Cloud Run
// service (different platform; Supabase never reveals a saved secret's value). So
// the MAG Sales Hub (Cloud Run) POSTs the pre-built raw message here, and this
// function — which CAN read the secret — does the Gmail work. The sales app's own
// Drive/Sheets reads use a different token (julienne@) and never touch this.
//
// Auth: a shared secret in the `x-leaderx-token` header must equal the
// LEADERX_DRAFT_FN_TOKEN edge-function secret. Deploy with verify_jwt = false so
// the caller doesn't need a Supabase JWT (it authenticates via this header).
//
// Request  (POST, JSON): { raw: <base64url RFC-822 message>, label?: string }
// Response (JSON):       { ok: true, id, messageId, labelId }

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_LABEL = "Leader X to Action";

const JSON_HEADERS = { "Content-Type": "application/json" };

// Access token cached per warm instance, refreshed ~1 min before expiry.
let cachedToken: { token: string; exp: number } | null = null;

async function getAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;

  const clientId = Deno.env.get("GMAIL_OAUTH_CLIENT_ID");
  const clientSecret = Deno.env.get("GMAIL_OAUTH_CLIENT_SECRET");
  const refreshToken = Deno.env.get("GMAIL_OAUTH_REFRESH_TOKEN");
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Missing GMAIL_OAUTH_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN");
  }

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Google token refresh failed: ${res.status} ${await res.text()}`);
  const json = await res.json();
  cachedToken = { token: json.access_token, exp: now + (json.expires_in ?? 3600) };
  return cachedToken.token;
}

// deno-lint-ignore no-explicit-any
async function gfetch(token: string, path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${GMAIL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...JSON_HEADERS, ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  // deno-lint-ignore no-explicit-any
  let data: any;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Gmail ${path} -> ${res.status} ${text}`);
    // deno-lint-ignore no-explicit-any
    (err as any).status = res.status;
    throw err;
  }
  return data;
}

// Match Gmail's own label normalization (case-insensitive, spaces/hyphens equal)
// so we reuse an existing "Leader X to Action" instead of creating a duplicate.
const normLabel = (s: string) => s.toLowerCase().replace(/[\s-]+/g, "-");

async function getOrCreateLabelId(token: string, name: string): Promise<string> {
  const want = normLabel(name);
  const find = async (): Promise<string | undefined> => {
    const data = await gfetch(token, "/labels");
    // deno-lint-ignore no-explicit-any
    return (data.labels ?? []).find((l: any) => normLabel(l.name) === want)?.id;
  };
  const existing = await find();
  if (existing) return existing;
  try {
    const created = await gfetch(token, "/labels", {
      method: "POST",
      body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
    });
    return created.id;
  } catch (e) {
    // 409 = a conflicting label already exists (different case/spacing) — re-find.
    // deno-lint-ignore no-explicit-any
    if ((e as any).status === 409) { const again = await find(); if (again) return again; }
    throw e;
  }
}

function tokenEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405, headers: JSON_HEADERS });
  }

  const expected = Deno.env.get("LEADERX_DRAFT_FN_TOKEN") ?? "";
  const got = req.headers.get("x-leaderx-token") ?? "";
  if (!expected || !tokenEqual(expected, got)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: JSON_HEADERS });
  }

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: "invalid JSON body" }), { status: 400, headers: JSON_HEADERS });
  }
  const raw = body?.raw;
  if (typeof raw !== "string" || !raw) {
    return new Response(JSON.stringify({ error: "missing 'raw' (base64url RFC-822 message)" }), { status: 400, headers: JSON_HEADERS });
  }
  const label = (typeof body?.label === "string" && body.label.trim()) ? body.label.trim() : DEFAULT_LABEL;

  try {
    const token = await getAccessToken();
    const draft = await gfetch(token, "/drafts", { method: "POST", body: JSON.stringify({ message: { raw } }) });
    const messageId = draft?.message?.id;
    let labelId: string | null = null;
    if (messageId) {
      labelId = await getOrCreateLabelId(token, label);
      await gfetch(token, `/messages/${messageId}/modify`, {
        method: "POST",
        body: JSON.stringify({ addLabelIds: [labelId] }),
      });
    }
    return new Response(JSON.stringify({ ok: true, id: draft.id, messageId, labelId }), { status: 200, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message ?? e) }), { status: 502, headers: JSON_HEADERS });
  }
});
