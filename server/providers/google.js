// Google API provider — a tiny REST client for Drive, Sheets and Gmail that acts
// AS james@myadventuregroup.com.au via an OAuth refresh token (installed-app flow).
//
// Deliberately dependency-free: it uses Node 20's global fetch and refreshes the
// access token by hand, keeping the project's lean dependency set (no googleapis).
// This mirrors email_drafter_edge_function's "act as james@ with a refresh token"
// approach, extended with Drive + Sheets read scopes so the Leader X Batch Email
// Drafter can read the campaign folder and leave drafts in James's mailbox.
//
// When Google isn't configured (missing OAuth env), hasSource('google') is false
// and callers surface a "not configured" state — nothing here hard-fails at import.

import { config, hasSource } from '../config.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_URL = 'https://www.googleapis.com/drive/v3';
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const GMAIL_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';

// Cached access token { value, expiresAt(ms) }. Refreshed ~1 min before expiry.
let _token = null;

function assertConfigured() {
  if (!hasSource('google')) {
    const err = new Error('Google API is not configured (GOOGLE_OAUTH_CLIENT_ID / _SECRET / _REFRESH_TOKEN).');
    err.code = 'GOOGLE_NOT_CONFIGURED';
    throw err;
  }
}

/** Exchange the refresh token for a short-lived access token (cached). */
async function getAccessToken() {
  assertConfigured();
  if (_token && _token.expiresAt - 60_000 > Date.now()) return _token.value;

  const body = new URLSearchParams({
    client_id: config.google.oauthClientId,
    client_secret: config.google.oauthClientSecret,
    refresh_token: config.google.oauthRefreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status}): ${data.error_description || data.error || 'unknown'}`);
  }
  _token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return _token.value;
}

/** Authenticated fetch against a Google API. Throws on non-2xx with a useful message. */
async function gfetch(url, opts = {}) {
  const token = await getAccessToken();
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
  });
  if (res.status === 204) return {};
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && data.error && (data.error.message || data.error)) || text || `HTTP ${res.status}`;
    const err = new Error(`Google API ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Shared-drive-safe list params (works for My Drive and Shared Drives alike).
const SHARED = 'supportsAllDrives=true&includeItemsFromAllDrives=true';

/** List non-trashed sub-folders of `parentId`, name-sorted → [{ id, name }]. */
export async function listSubFolders(parentId) {
  const q = encodeURIComponent(
    `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const out = [];
  let pageToken = '';
  do {
    const url =
      `${DRIVE_URL}/files?q=${q}&fields=nextPageToken,files(id,name)&orderBy=name&pageSize=200&${SHARED}` +
      (pageToken ? `&pageToken=${pageToken}` : '');
    const data = await gfetch(url);
    (data.files || []).forEach((f) => out.push({ id: f.id, name: f.name }));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return out;
}

/** List non-trashed Google Sheets directly inside `folderId` → [{ id, name }]. */
export async function listSpreadsheets(folderId) {
  const q = encodeURIComponent(
    `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`
  );
  const out = [];
  let pageToken = '';
  do {
    const url =
      `${DRIVE_URL}/files?q=${q}&fields=nextPageToken,files(id,name)&orderBy=name&pageSize=200&${SHARED}` +
      (pageToken ? `&pageToken=${pageToken}` : '');
    const data = await gfetch(url);
    (data.files || []).forEach((f) => out.push({ id: f.id, name: f.name }));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return out;
}

/** Title of the first tab (sheetId order 0) of a spreadsheet. */
export async function firstTabTitle(spreadsheetId) {
  const url = `${SHEETS_URL}/${spreadsheetId}?fields=sheets.properties(title,index)`;
  const data = await gfetch(url);
  const sheets = (data.sheets || []).map((s) => s.properties || {});
  if (!sheets.length) return null;
  sheets.sort((a, b) => (a.index || 0) - (b.index || 0));
  return sheets[0].title || null;
}

/** Read a value range → array of row arrays (missing cells are undefined). */
export async function readValues(spreadsheetId, range) {
  const url = `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}?majorDimension=ROWS`;
  const data = await gfetch(url);
  return data.values || [];
}

/** Create a Gmail draft from a raw RFC-822 message (base64url). Returns { id }. */
export async function createDraft(rawBase64Url) {
  const data = await gfetch(`${GMAIL_URL}/drafts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { raw: rawBase64Url } }),
  });
  return { id: data.id, messageId: data.message && data.message.id };
}

/** Send a Gmail message from a raw RFC-822 message (base64url). Returns { id }. */
export async function sendMessage(rawBase64Url) {
  const data = await gfetch(`${GMAIL_URL}/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: rawBase64Url }),
  });
  return { id: data.id };
}
