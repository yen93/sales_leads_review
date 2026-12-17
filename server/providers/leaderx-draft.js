// Leader X draft client — offloads Gmail DRAFT creation to the Supabase edge
// function `create-leaderx-draft`.
//
// Why offload: that edge function holds James's Gmail OAuth refresh token (the one
// already saved as GMAIL_OAUTH_* edge-function secrets by
// email_drafter_edge_function on the same Supabase project). Supabase never reveals
// a saved secret's value, and a Cloud Run service can't read a Supabase edge
// secret anyway — so instead of moving James's credential here, we POST the
// pre-built raw RFC-822 message to the function, which creates the draft in James's
// mailbox and labels it "Leader X to Action".
//
// The sales app's Drive/Sheets reads use a SEPARATE token (julienne@, GOOGLE_OAUTH_*
// in server/providers/google.js); this module is only the Gmail-draft hop. When the
// function isn't wired (missing url/token), callers surface a "not configured" state.

import { config, hasSource } from '../config.js';

export function leaderxDraftConfigured() {
  return hasSource('leaderxDraft');
}

/**
 * Create a Gmail draft in James's mailbox from a raw RFC-822 message (base64url),
 * labelled `label` (default "Leader X to Action", applied by the function).
 * Returns { id, messageId, labelId }. Throws on a non-2xx response.
 */
export async function createLeaderXDraft(rawBase64Url, label) {
  if (!hasSource('leaderxDraft')) {
    const err = new Error('Leader X draft function is not configured (LEADERX_DRAFT_FN_URL / LEADERX_DRAFT_FN_TOKEN).');
    err.code = 'DRAFT_FN_NOT_CONFIGURED';
    throw err;
  }
  const res = await fetch(config.leaderxDraft.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-leaderx-token': config.leaderxDraft.token,
    },
    body: JSON.stringify(label ? { raw: rawBase64Url, label } : { raw: rawBase64Url }),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && data.error) || text || `HTTP ${res.status}`;
    const err = new Error(`Leader X draft function ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return { id: data.id, messageId: data.messageId, labelId: data.labelId };
}
