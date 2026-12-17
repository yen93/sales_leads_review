// Leader X — Batch Email Drafter engine.
//
// Given a set of sub-folders inside the Leader X campaign Drive folder, this:
//   1. lists the Google Sheets in each selected sub-folder,
//   2. reads the first tab of each sheet (col B = recipient email, col C = first
//      name — a header row is skipped automatically because it has no email),
//   3. builds a personalised copy of email_draft.html per recipient (filling the
//      first-name / years / photo-album-link placeholders), and
//   4. creates a Gmail DRAFT (never sends) in James's mailbox, with the Leader X
//      one-pager PDF attached.
// It then emails a completion summary to the requester + any notify addresses.
//
// Placeholder rules (from prompt/161226_leader_x_batch_email_drafter.txt):
//   • firstname_placeholder → col C of the row.
//   • years_placeholder     → based on the folder's year ("Autumn 2024" → 2024).
//   • hyperlink_placeholder → the photo album for the folder's season; if that
//     season has no album, the whole "I thought you might enjoy… relive the
//     adventure." paragraph is removed.
//
// Runs as a background job (drafting a cohort can be slow); the submit returns a
// jobId the page can poll, and the completion email is the durable result.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSource } from '../config.js';
import {
  listSubFolders,
  listSpreadsheets,
  firstTabTitle,
  readValues,
} from '../providers/google.js';
import { createLeaderXDraft, leaderxDraftConfigured } from '../providers/leaderx-draft.js';
import { sendMail } from '../lib/mailer.js';
import { q, supabaseConfigured } from '../providers/supabase.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');

// --- Campaign constants -----------------------------------------------------

// The Leader X campaign Drive folder (sub-folders are the per-season cohorts).
// From the task's drive_folder link.
export const DRIVE_FOLDER_ID = '18kbfUNBNX764K8o1gEdiXwETRil-29JB';

// Season → shared Google Photos album. A cohort whose "Season Year" isn't here
// gets the album paragraph removed from its email. Keyed "Season Year".
const PHOTO_ALBUMS = {
  'Autumn 2024': 'https://photos.google.com/share/AF1QipOVmFaWEudbqZAXX3nr75K8PL_EUJRympQaZ8sNdztRaligQTSIXWdHtN9I1W7AaA?key=U290MEFwNDdyRFNSUVkyLUJ0NDRXLU42V0k0SEpn',
  'Spring 2024': 'https://photos.google.com/share/AF1QipMHAEEQpJjwrGKC3NM-L71aA0DemCyg_ghK--XQjqLwdorOWHhDQnuFdjeW7atHkw?key=T3NyNUw2akxTODNwdEl6Ql95aFRieHNfOHYyYTNB',
  'Spring 2025': 'https://photos.google.com/share/AF1QipPN75E_tcapJaNgDUgXojuL3ZUPsnItiqpUrWrcEKrvZ7m1BBoBoZprXO5OLIQI6w?key=QXpiNndIc1hWVzBKeFZ6R3lrcUhTR3Y4ZEJDbldB',
  'Autumn 2026': 'https://photos.google.com/share/AF1QipOW1Yb75mS730TUQfJIA3sQvG2DwmJ4wx2GLnvgGoK4ccPzSA7mCQhFZgmB6vSuqA?key=MTRMdTdEa3hZR3pMVElTZmUyZWVoNTV6YzRmUEJ3',
};

const SEASONS = ['Summer', 'Autumn', 'Winter', 'Spring', 'Fall'];

// Draft headers. Subject per the campaign brief (171226 notes). Contains an emoji,
// which encodeHeader() RFC-2047-encodes for the Subject header.
const SUBJECT = 'Invest in Your Rising Stars with Leader X 🏕️';
const FROM = 'James Castrission <james@myadventuregroup.com.au>';

// Gmail label the drafts are filed under in James's mailbox (task main_task.8).
// The create-leaderx-draft edge function creates the label if it doesn't exist.
const DRAFT_LABEL = 'Leader X to Action';

// Runtime assets — loaded lazily and cached on first draft (NOT at import time),
// so a missing asset degrades the drafter into a clear error instead of crashing
// the whole server at startup ("a missing dependency degrades, never breaks").
const PDF_FILENAME = 'LeaderX_March_2027.pdf';
let _templateHtml = null;
let _pdfBase64 = null;

function getTemplateHtml() {
  if (_templateHtml == null) _templateHtml = fs.readFileSync(path.join(ROOT, 'email_draft.html'), 'utf8');
  return _templateHtml;
}
function getPdfBase64() {
  if (_pdfBase64 == null) _pdfBase64 = fs.readFileSync(path.join(ROOT, 'server', 'assets', PDF_FILENAME)).toString('base64');
  return _pdfBase64;
}

// --- Helpers ----------------------------------------------------------------

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function isEmail(s) { return EMAIL_RE.test(String(s || '').trim()); }

/** Parse "Autumn 2024" (any order/spacing) → { season, year, label } or null. */
function parseCohort(folderName) {
  const name = String(folderName || '');
  const yearMatch = name.match(/(19|20)\d{2}/);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  let season = null;
  for (const s of SEASONS) {
    if (new RegExp('\\b' + s + '\\b', 'i').test(name)) { season = s === 'Fall' ? 'Autumn' : s; break; }
  }
  if (!year || !season) return { season, year, label: null };
  return { season, year, label: `${season} ${year}` };
}

/** "almost X" phrasing for the years_placeholder, from folder year → now. */
function yearsPhrase(folderYear) {
  const diff = new Date().getFullYear() - folderYear;
  if (diff >= 2) return `${diff} years`;
  return 'a year';
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** Fill the template for one recipient. albumUrl null → drop the album paragraph. */
function renderEmailHtml({ firstName, folderYear, albumUrl }) {
  let html = getTemplateHtml();
  if (albumUrl) {
    const link = `<a href="${escHtml(albumUrl)}" target="_blank" rel="noopener">here</a>`;
    html = html.replace(/hyperlink_placeholder/g, link);
  } else {
    // Remove the whole "I thought you might enjoy … to relive the adventure."
    // paragraph (and the blank spacer line that follows it).
    html = html.replace(
      /<div>I thought you might enjoy[\s\S]*?to relive the adventure\.<\/div>\s*(?:<div><br><\/div>\s*)?/,
      ''
    );
  }
  html = html.replace(/firstname_placeholder/g, escHtml(firstName || 'there'));
  html = html.replace(/years_placeholder/g, yearsPhrase(folderYear));
  return html;
}

/** RFC-2047 encode a header value if it contains non-ASCII. */
function encodeHeader(value) {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function chunk76(b64) { return b64.replace(/.{76}/g, '$&\r\n'); }

/** Build a base64url RFC-822 message: HTML body + the one-pager PDF attachment. */
function buildRawMessage({ to, html }) {
  const boundary = 'leaderx_' + Math.random().toString(36).slice(2);
  const parts = [
    `From: ${FROM}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(SUBJECT)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    chunk76(Buffer.from(html, 'utf8').toString('base64')),
    `--${boundary}`,
    `Content-Type: application/pdf; name="${PDF_FILENAME}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${PDF_FILENAME}"`,
    '',
    chunk76(getPdfBase64()),
    `--${boundary}--`,
    '',
  ];
  return Buffer.from(parts.join('\r\n'), 'utf8').toString('base64url');
}

// --- Public: folder listing -------------------------------------------------

/**
 * Sub-folders of the campaign Drive folder, for the page's multi-select.
 * Returns { configured:false } when Google isn't wired yet (parallels the
 * Hunter "not configured" convention), else { configured:true, folders:[{id,name}] }.
 */
export async function listCampaignFolders() {
  if (!googleConfigured()) return { configured: false, folders: [] };
  const folders = await listSubFolders(DRIVE_FOLDER_ID);
  return { configured: true, folders };
}

function googleConfigured() {
  return hasSource('google');
}

// --- Public: the batch job --------------------------------------------------

// In-memory job registry. Jobs are ephemeral (lost on restart); the completion
// email — not this registry — is the durable record of a run.
const jobs = new Map();
let seq = 0;

export function getJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  return {
    id: j.id, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt,
    folders: j.folderNames, counts: j.counts, errors: j.errors.slice(0, 20), error: j.error,
  };
}

/**
 * Start a batch-draft job. Validates the requested folder ids against the real
 * sub-folders of the campaign folder (so only campaign cohorts can be read).
 * Returns { jobId } immediately; the work runs in the background.
 */
export async function startBatchDraft({ folderIds, requesterEmail, notifyEmails }) {
  if (!googleConfigured()) { const e = new Error('Google (Drive/Sheets) access is not configured.'); e.code = 'GOOGLE_NOT_CONFIGURED'; throw e; }
  if (!leaderxDraftConfigured()) { const e = new Error('Gmail draft function is not configured.'); e.code = 'DRAFT_FN_NOT_CONFIGURED'; throw e; }
  if (!Array.isArray(folderIds) || !folderIds.length) { const e = new Error('Select at least one folder.'); e.code = 'NO_FOLDERS'; throw e; }

  const all = await listSubFolders(DRIVE_FOLDER_ID);
  const byId = new Map(all.map((f) => [f.id, f]));
  const chosen = folderIds.filter((id) => byId.has(id)).map((id) => byId.get(id));
  if (!chosen.length) { const e = new Error('None of the selected folders are in the campaign folder.'); e.code = 'NO_FOLDERS'; throw e; }

  const id = `job_${Date.now()}_${++seq}`;
  const job = {
    id, status: 'processing', startedAt: new Date().toISOString(), finishedAt: null,
    requesterEmail, notifyEmails: notifyEmails || [],
    folderNames: chosen.map((f) => f.name),
    counts: { drafted: 0, skipped: 0, failed: 0 }, errors: [], error: null,
    perFolder: [],
  };
  jobs.set(id, job);

  // Fire-and-forget; errors are captured onto the job + the completion email.
  runJob(job, chosen).catch((err) => {
    job.status = 'error';
    job.error = err.message;
    job.finishedAt = new Date().toISOString();
    sendCompletionEmail(job).catch((e) => console.error('[leaderx] completion email failed:', e.message));
  });

  return { jobId: id };
}

/**
 * Record one created draft in public.leader_x_draft_log (feeds the planned
 * post-approval batch sender). Best-effort: skips silently when Supabase isn't
 * configured or the draft has no id; the caller swallows any thrown error.
 */
async function logDraft({ draft, email, firstName, folder, cohort, job }) {
  if (!supabaseConfigured() || !draft || !draft.id) return;
  await q(
    `insert into public.leader_x_draft_log
       (draft_id, message_id, recipient_email, first_name, folder_name, season, cohort_year, subject, gmail_label, requester_email, job_id, status)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'drafted')
     on conflict (draft_id) do nothing`,
    [
      draft.id, draft.messageId || null, email, firstName || null,
      folder.name, cohort.season || null, cohort.year || null,
      SUBJECT, DRAFT_LABEL, job.requesterEmail || null, job.id,
    ]
  );
}

async function runJob(job, folders) {
  const seenEmails = new Set(); // dedupe recipients across the whole run

  for (const folder of folders) {
    const cohort = parseCohort(folder.name);
    const albumUrl = cohort.label ? (PHOTO_ALBUMS[cohort.label] || null) : null;
    const fRec = { folder: folder.name, drafted: 0, skipped: 0, failed: 0, hadAlbum: !!albumUrl };
    job.perFolder.push(fRec);

    let sheets = [];
    try {
      sheets = await listSpreadsheets(folder.id);
    } catch (err) {
      job.errors.push(`${folder.name}: could not list sheets — ${err.message}`);
      continue;
    }

    for (const sheet of sheets) {
      let title, rows;
      try {
        title = await firstTabTitle(sheet.id);
        if (!title) { job.errors.push(`${folder.name}/${sheet.name}: no tabs.`); continue; }
        const range = `'${title.replace(/'/g, "''")}'!A:C`;
        rows = await readValues(sheet.id, range);
      } catch (err) {
        job.errors.push(`${folder.name}/${sheet.name}: could not read — ${err.message}`);
        continue;
      }

      for (const row of rows) {
        const email = String((row && row[1]) || '').trim(); // col B
        // col C may hold a full name; the greeting uses the FIRST word only.
        const firstName = String((row && row[2]) || '').trim().split(/\s+/)[0] || ''; // col C
        if (!isEmail(email)) { continue; } // header row / blank → silently skip
        const key = email.toLowerCase();
        if (seenEmails.has(key)) { job.counts.skipped++; fRec.skipped++; continue; }
        seenEmails.add(key);

        try {
          const html = renderEmailHtml({
            firstName,
            folderYear: cohort.year || new Date().getFullYear(),
            albumUrl,
          });
          const draft = await createLeaderXDraft(buildRawMessage({ to: email, html }), DRAFT_LABEL);
          job.counts.drafted++; fRec.drafted++;
          // Best-effort log for the planned post-approval batch sender. A logging
          // failure must NOT undo/retry the draft (it's already created).
          try {
            await logDraft({ draft, email, firstName, folder, cohort, job });
          } catch (err) {
            if (job.errors.length < 50) job.errors.push(`${email}: draft created but DB log failed — ${err.message}`);
          }
        } catch (err) {
          job.counts.failed++; fRec.failed++;
          if (job.errors.length < 50) job.errors.push(`${email}: draft failed — ${err.message}`);
        }
      }
    }
  }

  job.status = 'done';
  job.finishedAt = new Date().toISOString();
  await sendCompletionEmail(job).catch((e) => console.error('[leaderx] completion email failed:', e.message));
}

async function sendCompletionEmail(job) {
  const recipients = [job.requesterEmail, ...(job.notifyEmails || [])]
    .map((e) => String(e || '').trim())
    .filter((e) => isEmail(e));
  if (!recipients.length) return;

  const ok = job.status === 'done';
  const subjectText = ok
    ? `Leader X drafts ready — ${job.counts.drafted} created`
    : 'Leader X batch drafter — run failed';

  const perFolderRows = job.perFolder.map((f) =>
    `<tr><td style="padding:4px 10px;border:1px solid #ddd">${escHtml(f.folder)}</td>` +
    `<td style="padding:4px 10px;border:1px solid #ddd">${f.drafted}</td>` +
    `<td style="padding:4px 10px;border:1px solid #ddd">${f.skipped}</td>` +
    `<td style="padding:4px 10px;border:1px solid #ddd">${f.failed}</td>` +
    `<td style="padding:4px 10px;border:1px solid #ddd">${f.hadAlbum ? 'yes' : 'no (paragraph removed)'}</td></tr>`
  ).join('');
  const errorsHtml = job.errors.length
    ? `<p><strong>Notes / errors (${job.errors.length}):</strong></p><ul>${job.errors.map((e) => `<li>${escHtml(e)}</li>`).join('')}</ul>`
    : '';

  const html =
    `<p>${ok ? 'Your Leader X batch draft run has finished.' : 'The Leader X batch draft run did not complete.'}</p>` +
    (job.error ? `<p style="color:#b00"><strong>Error:</strong> ${escHtml(job.error)}</p>` : '') +
    `<p><strong>Totals:</strong> ${job.counts.drafted} drafted · ${job.counts.skipped} skipped (duplicates) · ${job.counts.failed} failed.</p>` +
    (perFolderRows
      ? `<table style="border-collapse:collapse;font-size:14px"><thead><tr>` +
        `<th style="padding:4px 10px;border:1px solid #ddd;text-align:left">Folder</th>` +
        `<th style="padding:4px 10px;border:1px solid #ddd">Drafted</th>` +
        `<th style="padding:4px 10px;border:1px solid #ddd">Skipped</th>` +
        `<th style="padding:4px 10px;border:1px solid #ddd">Failed</th>` +
        `<th style="padding:4px 10px;border:1px solid #ddd">Album</th></tr></thead><tbody>${perFolderRows}</tbody></table>`
      : '') +
    errorsHtml +
    `<p style="color:#666">Drafts (not sent) are in James's Gmail, under the "${escHtml(DRAFT_LABEL)}" label. Requested by ${escHtml(job.requesterEmail || 'unknown')}.</p>`;

  // Sent over the site's own SMTP (MAG Sales Hub / julienne@) — NOT as James. This
  // is just an internal completion notice, so it doesn't need James's Gmail token;
  // that token is only used (via the edge function) to create the drafts.
  await sendMail({ to: recipients, subject: subjectText, html });
}
