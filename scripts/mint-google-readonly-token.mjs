// Mint a Google OAuth refresh token for the Leader X drafter's Drive + Sheets READS.
//
// One-time, run LOCALLY by the person whose Google access should be used (Julienne —
// she has team access to the Leader X campaign files). It runs the installed-app
// "loopback" flow: opens a consent URL, captures the redirect on 127.0.0.1, and
// exchanges the code for a long-lived refresh token, which it prints. Nothing is
// written to disk or sent anywhere — copy the printed refresh token into the
// GOOGLE_OAUTH_REFRESH_TOKEN secret (see deploy_updates.txt).
//
// Scopes requested (read-only — Gmail drafts are handled by the edge function, so no
// Gmail scope here):
//   https://www.googleapis.com/auth/drive.readonly
//   https://www.googleapis.com/auth/spreadsheets.readonly
//
// Usage:
//   node scripts/mint-google-readonly-token.mjs <path-to-client_secret.json>
//   (or set GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET in the env instead)
//
// Prereqs in the client's GCP project (claudegwscli-502400): Drive API + Sheets API
// enabled, and the OAuth consent screen set to INTERNAL (otherwise the restricted
// drive.readonly scope makes the refresh token expire after 7 days).

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { URL } from 'node:url';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/spreadsheets.readonly',
];

function loadClient() {
  const file = process.argv[2];
  if (file) {
    const raw = readFileSync(file, 'utf8').replace(/^﻿/, '');
    // Prefer proper JSON (Google's downloaded client_secret.json)...
    try {
      const parsed = JSON.parse(raw);
      const c = parsed.installed || parsed.web || parsed;
      if (c.client_id && c.client_secret) return { clientId: c.client_id, clientSecret: c.client_secret };
    } catch { /* fall through */ }
    // ...otherwise pull the two values out by pattern (handles a file whose quotes
    // or colons got stripped). client_id ends in .apps.googleusercontent.com; a
    // Google client secret starts with GOCSPX-.
    const idMatch = raw.match(/[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com/i);
    const secretMatch = raw.match(/GOCSPX-[A-Za-z0-9_-]+/);
    if (idMatch && secretMatch) return { clientId: idMatch[0], clientSecret: secretMatch[0] };
    throw new Error(`Could not find a client_id / client_secret in ${file}`);
  }
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Pass a client_secret.json path, or set GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET.');
  }
  return { clientId, clientSecret };
}

function openBrowser(url) {
  // NB: Windows `cmd /c start` splits the URL at the first `&`, dropping every query
  // param after client_id — use PowerShell Start-Process, which keeps it intact.
  try {
    if (process.platform === 'win32') {
      spawn('powershell', ['-NoProfile', '-Command', `Start-Process '${url}'`], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    }
  } catch { /* print only — the URL is logged above for manual paste */ }
}

async function main() {
  const { clientId, clientSecret } = loadClient();

  // Loopback redirect: a desktop (installed) client accepts http://127.0.0.1:<any port>.
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}`;

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', SCOPES.join(' '));
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent'); // force a refresh_token every time

  console.log('\nSign in AS JULIENNE and approve in the browser. If it does not open, paste this URL:\n');
  console.log(authUrl.toString() + '\n');
  openBrowser(authUrl.toString());

  const code = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for consent (5 min).')), 5 * 60 * 1000);
    server.on('request', (req, res) => {
      const u = new URL(req.url, redirectUri);
      const err = u.searchParams.get('error');
      const c = u.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body style="font-family:sans-serif"><h3>${err ? 'Consent failed: ' + err : 'Done — you can close this tab.'}</h3></body></html>`);
      clearTimeout(timeout);
      if (err) return reject(new Error('Consent error: ' + err));
      if (c) return resolve(c);
      reject(new Error('No authorization code in the redirect.'));
    });
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json();
  server.close();

  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${JSON.stringify(data)}`);
  if (!data.refresh_token) {
    throw new Error('No refresh_token returned. Revoke the app at myaccount.google.com/permissions and retry (prompt=consent is set, but a prior grant can suppress it).');
  }

  console.log('\n==================== COPY THESE ====================');
  console.log('GOOGLE_OAUTH_CLIENT_ID     =', clientId);
  console.log('GOOGLE_OAUTH_CLIENT_SECRET =', clientSecret);
  console.log('GOOGLE_OAUTH_REFRESH_TOKEN =', data.refresh_token);
  console.log('====================================================');
  console.log('\nGranted scopes:', data.scope || SCOPES.join(' '));
}

main().catch((e) => { console.error('\nERROR:', e.message); process.exit(1); });
