// MAG Sales Hub — a standalone slice of the MAG Metrics dashboard that
// hosts only the three lead-review queues (Alternate, Instagram, Education).
//
// Same passwordless (email-code) auth and the same per-user review permissions
// as the parent dashboard, backed by the same Supabase tables. The front-end
// in public/ is plain static HTML/CSS/JS served directly by Express.

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authRouter, requireAuth, requireFullAccess } from './auth.js';
import { canReviewAltLeads, canReviewEducLeads, canReviewInstaLeads } from './users.js';
import { getAlternateLeads, setAlternateLeadReview, getAlternateEnrichCredits, enrichAlternateLeads, setAlternateLeadManualEmail } from './metrics/alternate-leads.js';
import { getEducationLeads, setEducationLeadReview, getEducationEnrichCredits, enrichEducationLeads, setEducationLeadManualEmail } from './metrics/education-leads.js';
import { getEducationOutreach, addManualEducationLead, updateManualEducationLead, deleteManualEducationLead } from './metrics/education-outreach.js';
import { getInstaLeads, setInstaLeadReview } from './metrics/insta-leads.js';
import { listCampaignFolders, startBatchDraft, getJob } from './leaderx/batch-drafter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json({ limit: '2mb' }));

// Health check (useful for Cloud Run / uptime checks).
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Auth routes: /api/request-code, /api/verify-code, /api/me
app.use('/api', authRouter);

// ---------------------------------------------------------------------------
// Sales lead-review resources. GET is uncached (tiny tables, reviewers need
// fresh state) and tells the client whether THIS user may tag (`canReview`).
// POST is gated server-side by the same per-queue permission. A decision is
// 'send' | 'skip' | null (reset).
// ---------------------------------------------------------------------------
const sales = express.Router();
sales.use(requireAuth);
sales.use(requireFullAccess); // restricted (partner) users can't read sales data

// Map a manual education-lead validation/config error code to a response. Returns
// the sent response (truthy) when it handled `out`, or null when there's no error
// code to handle (success, or a null = "not found / not fresh" the caller maps).
function manualLeadError(res, out) {
  const MSG = {
    'missing-account': 'Enter the school or association name.',
    'invalid-kind': 'Choose School or Association.',
    'missing-firstname': 'Enter the contact first name.',
    'missing-lastname': 'Enter the contact last name.',
    'missing-role': 'Enter the contact role.',
    'missing-email': 'Enter the contact email.',
    'invalid-email': 'Enter a valid email address.',
  };
  if (!out || !out.error) return null;
  if (out.error === 'not-configured') return res.status(503).json({ error: 'Data source not configured.' });
  if (MSG[out.error]) return res.status(400).json({ error: MSG[out.error] });
  return res.status(400).json({ error: 'Invalid lead details.' });
}

function validateReview(req, res) {
  const id = Number(req.params.id);
  const decision = req.body && req.body.decision;
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid lead id.' });
    return null;
  }
  if (decision != null && decision !== 'send' && decision !== 'skip') {
    res.status(400).json({ error: 'decision must be "send", "skip" or null.' });
    return null;
  }
  return { id, decision: decision || null };
}

// --- Alternate Leads ---
sales.get('/alternate-leads', async (req, res) => {
  try {
    const payload = await getAlternateLeads();
    res.json({ ...payload, canReview: canReviewAltLeads(req.user && req.user.email) });
  } catch (err) {
    console.error('[sales:alternate-leads]', err);
    res.status(502).json({ error: 'Failed to load alternate leads from data source.', detail: err.message });
  }
});
sales.post('/alternate-leads/:id/review', async (req, res) => {
  if (!canReviewAltLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can review alternate leads.' });
  }
  const v = validateReview(req, res);
  if (!v) return;
  try {
    const out = await setAlternateLeadReview(v.id, v.decision, req.user.email);
    if (!out) return res.status(404).json({ error: 'Lead not found or already processed.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:alternate-leads review]', err);
    res.status(502).json({ error: 'Failed to save the review.', detail: err.message });
  }
});

// Manual enrichment — a reviewer types an email for a lead Hunter couldn't find
// one for. Writes email + manually_enriched_by + manual_enrichment_datetime.
sales.post('/alternate-leads/:id/manual-email', async (req, res) => {
  if (!canReviewAltLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich alternate leads.' });
  }
  const id = Number(req.params.id);
  const email = req.body && req.body.email;
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid lead id.' });
  try {
    const out = await setAlternateLeadManualEmail(id, email, req.user.email);
    if (out && out.error === 'invalid-email') return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!out) return res.status(404).json({ error: 'Lead not found, already has an email, or is no longer approved.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:alternate-leads manual-email]', err);
    res.status(502).json({ error: 'Failed to save the email.', detail: err.message });
  }
});

// Hunter.io enrichment for the For-enrichment bucket. GET exposes the remaining
// credits (so the modal can budget); POST runs the lookups and writes found
// emails back in place. Both are gated by the alternate-leads review permission.
sales.get('/alternate-leads/enrich/credits', async (req, res) => {
  if (!canReviewAltLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich alternate leads.' });
  }
  try {
    res.json(await getAlternateEnrichCredits());
  } catch (err) {
    console.error('[sales:alternate-leads enrich credits]', err);
    res.status(502).json({ error: 'Failed to read Hunter.io credits.', detail: err.message });
  }
});
sales.post('/alternate-leads/enrich', async (req, res) => {
  if (!canReviewAltLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich alternate leads.' });
  }
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'Provide a non-empty "ids" array of lead ids to enrich.' });
  }
  try {
    const out = await enrichAlternateLeads(ids, req.user.email);
    res.json(out);
  } catch (err) {
    if (err.code === 'INSUFFICIENT_CREDITS') {
      return res.status(400).json({ error: err.message, code: 'INSUFFICIENT_CREDITS' });
    }
    console.error('[sales:alternate-leads enrich]', err);
    res.status(502).json({ error: 'Enrichment failed.', detail: err.message });
  }
});

// --- Education Leads ---
sales.get('/education-leads', async (req, res) => {
  try {
    const payload = await getEducationLeads();
    res.json({ ...payload, canReview: canReviewEducLeads(req.user && req.user.email) });
  } catch (err) {
    console.error('[sales:education-leads]', err);
    res.status(502).json({ error: 'Failed to load education leads from data source.', detail: err.message });
  }
});
sales.post('/education-leads/:id/review', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can review education leads.' });
  }
  const v = validateReview(req, res);
  if (!v) return;
  try {
    const out = await setEducationLeadReview(v.id, v.decision, req.user.email);
    if (!out) return res.status(404).json({ error: 'Lead not found.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:education-leads review]', err);
    res.status(502).json({ error: 'Failed to save the review.', detail: err.message });
  }
});

// Manual enrichment — a reviewer types a contact email for an org Hunter couldn't
// find one for. Writes poc_email + manually_enriched_by + manual_enrichment_datetime.
sales.post('/education-leads/:id/manual-email', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich education leads.' });
  }
  const id = Number(req.params.id);
  const email = req.body && req.body.email;
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid lead id.' });
  try {
    const out = await setEducationLeadManualEmail(id, email, req.user.email);
    if (out && out.error === 'invalid-email') return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!out) return res.status(404).json({ error: 'Lead not found, already has an email, or is no longer approved.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:education-leads manual-email]', err);
    res.status(502).json({ error: 'Failed to save the email.', detail: err.message });
  }
});

// Hunter.io enrichment for the education For-enrichment bucket.
sales.get('/education-leads/enrich/credits', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich education leads.' });
  }
  try {
    res.json(await getEducationEnrichCredits());
  } catch (err) {
    console.error('[sales:education-leads enrich credits]', err);
    res.status(502).json({ error: 'Failed to read Hunter.io credits.', detail: err.message });
  }
});
sales.post('/education-leads/enrich', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can enrich education leads.' });
  }
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'Provide a non-empty "ids" array of lead ids to enrich.' });
  }
  try {
    const out = await enrichEducationLeads(ids, req.user.email);
    res.json(out);
  } catch (err) {
    if (err.code === 'INSUFFICIENT_CREDITS') {
      return res.status(400).json({ error: err.message, code: 'INSUFFICIENT_CREDITS' });
    }
    console.error('[sales:education-leads enrich]', err);
    res.status(502).json({ error: 'Enrichment failed.', detail: err.message });
  }
});

// Manually-added education leads — the cold-outreach tracker shown under the
// "Manually Added Leads" toggle on the Education Leads page. The GET is read-only
// (plain SELECTs of the manually_found_educ_leads + educ_processed_messages
// tables and the status dictionary) and exposes `canReview` so the client can
// show the "Input new leads" action to reviewers only. The POST lets a reviewer
// hand-add one prospect (plain INSERT; same reviewers as the scraped queue).
sales.get('/education-outreach', async (req, res) => {
  try {
    const payload = await getEducationOutreach();
    res.json({ ...payload, canReview: canReviewEducLeads(req.user && req.user.email) });
  } catch (err) {
    console.error('[sales:education-outreach]', err);
    res.status(502).json({ error: 'Failed to load education outreach from data source.', detail: err.message });
  }
});
sales.post('/education-outreach/leads', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can add education leads.' });
  }
  try {
    const out = await addManualEducationLead(req.body || {});
    const bad = manualLeadError(res, out);
    if (bad) return bad;
    res.json(out);
  } catch (err) {
    console.error('[sales:education-outreach add]', err);
    res.status(502).json({ error: 'Failed to add the lead.', detail: err.message });
  }
});
sales.put('/education-outreach/leads/:id', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can edit education leads.' });
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid lead id.' });
  try {
    const out = await updateManualEducationLead(id, req.body || {});
    const bad = manualLeadError(res, out);
    if (bad) return bad;
    if (!out) return res.status(409).json({ error: 'This lead can no longer be edited — the outreach pipeline has already started it.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:education-outreach update]', err);
    res.status(502).json({ error: 'Failed to update the lead.', detail: err.message });
  }
});
sales.delete('/education-outreach/leads/:id', async (req, res) => {
  if (!canReviewEducLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can delete education leads.' });
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid lead id.' });
  try {
    const out = await deleteManualEducationLead(id);
    if (out && out.error === 'not-configured') return res.status(503).json({ error: 'Data source not configured.' });
    if (!out) return res.status(409).json({ error: 'This lead can no longer be deleted — the outreach pipeline has already started it.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:education-outreach delete]', err);
    res.status(502).json({ error: 'Failed to delete the lead.', detail: err.message });
  }
});

// --- Instagram Leads ---
sales.get('/insta-leads', async (req, res) => {
  try {
    const payload = await getInstaLeads();
    res.json({ ...payload, canReview: canReviewInstaLeads(req.user && req.user.email) });
  } catch (err) {
    console.error('[sales:insta-leads]', err);
    res.status(502).json({ error: 'Failed to load Instagram leads from data source.', detail: err.message });
  }
});
sales.post('/insta-leads/:id/review', async (req, res) => {
  if (!canReviewInstaLeads(req.user && req.user.email)) {
    return res.status(403).json({ error: 'Only Liv, Julienne and James can review Instagram leads.' });
  }
  const v = validateReview(req, res);
  if (!v) return;
  try {
    const out = await setInstaLeadReview(v.id, v.decision, req.user.email);
    if (!out) return res.status(404).json({ error: 'Lead not found or already processed.' });
    res.json(out);
  } catch (err) {
    console.error('[sales:insta-leads review]', err);
    res.status(502).json({ error: 'Failed to save the review.', detail: err.message });
  }
});

// --- Leader X: Batch Email Drafter ---
// Lists the campaign Drive folder's sub-folders for the page's multi-select, and
// kicks off a background job that drafts (never sends) a personalised Gmail draft
// per recipient in James's mailbox, labelled "Leader X to Action". Drive/Sheets are
// read as julienne@ (GOOGLE_OAUTH_*); the drafts are created by the
// create-leaderx-draft Supabase edge function as james@ (it holds James's Gmail
// token). Degrades to a "not configured" state when either half isn't wired
// (parallels the Hunter enrichment convention).
sales.get('/leaderx/folders', async (_req, res) => {
  try {
    res.json(await listCampaignFolders());
  } catch (err) {
    console.error('[sales:leaderx folders]', err);
    res.status(502).json({ error: 'Failed to list campaign folders.', detail: err.message });
  }
});
sales.post('/leaderx/batch-draft', async (req, res) => {
  const folderIds = req.body && req.body.folderIds;
  // notifyEmails may arrive as an array or a comma/space/newline-separated string.
  let notifyEmails = (req.body && req.body.notifyEmails) || [];
  if (typeof notifyEmails === 'string') notifyEmails = notifyEmails.split(/[\s,;]+/);
  notifyEmails = (Array.isArray(notifyEmails) ? notifyEmails : []).map((e) => String(e).trim()).filter(Boolean);
  try {
    const out = await startBatchDraft({
      folderIds,
      requesterEmail: req.user.email, // authoritative — non-editable, from the token
      notifyEmails,
    });
    res.json(out);
  } catch (err) {
    if (err.code === 'GOOGLE_NOT_CONFIGURED') return res.status(503).json({ error: 'Google (Drive/Sheets) access is not configured yet.' });
    if (err.code === 'DRAFT_FN_NOT_CONFIGURED') return res.status(503).json({ error: 'The Gmail draft function is not configured yet.' });
    if (err.code === 'NO_FOLDERS') return res.status(400).json({ error: err.message });
    console.error('[sales:leaderx batch-draft]', err);
    res.status(502).json({ error: 'Failed to start the batch draft.', detail: err.message });
  }
});
sales.get('/leaderx/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found (it may have expired on a server restart).' });
  res.json(job);
});

app.use('/api/sales', sales);

// Static front-end (login + the three lead pages). Served after the API routes.
app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, () => {
  console.log(`[sales-leads-review] listening on :${PORT}`);
});
