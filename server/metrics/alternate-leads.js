// Alternate Leads — Liv's review queue (replaces the old "alternate_leads_found" Google Sheet).
//
// Source: public.alternate_leads (plain SELECT). A lead is FOR REVIEW while
// is_processed IS NULL AND status IS NULL AND sheet_remark IS NULL. Reviewing sets `status`:
//   'Send intro' = approved for the intro email · 'skip' = not pursued.
// (sheet_remark is only the legacy one-time copy of the old sheet: read as a fallback for the
// 74 leads tagged there, never written.)

import { q, supabaseConfigured } from '../providers/supabase.js';
import { findEmail, getHunterAccount, hunterConfigured } from '../providers/hunter.js';

const SRC = 'Supabase → alternate_leads';
export const REMARK_SEND = 'Send intro';
export const REMARK_SKIP = 'skip';

const SQL = `
  SELECT
    l.id, l.lead_type, l.org, l.poc_firstname, l.poc_lastname, l.poc_role, l.email,
    l.speaker, l.event, l.subject, l.source_table, l.status AS review_status,
    l.is_processed, l.sheet_remark, l.is_logged_for_dispatch, l.email_1st_date_sent AS intro_email_at,
    l.hunter_confidence, l.hunter_enrichment_datetime AS hunter_enriched_at,
    l.manual_enrichment_datetime AS manual_enriched_at, l.manually_enriched_by,
    COALESCE(l.datetime_logged, l.created_at) AS found_at,
    EXISTS (
      SELECT 1 FROM public.ai_verified_cold_leads v
      WHERE v.email = l.email AND v.email IS NOT NULL AND v.thread_id IS NOT NULL
    ) AS ai_verified,
    rv.set_by AS reviewed_by, rv.created_at AS reviewed_at
  FROM public.alternate_leads l
  LEFT JOIN LATERAL (
    SELECT set_by, created_at FROM public.alternate_leads_review_log g
    WHERE g.lead_id = l.id AND g.action = 'set' ORDER BY g.created_at DESC LIMIT 1
  ) rv ON TRUE
  ORDER BY COALESCE(l.datetime_logged, l.created_at) DESC, l.id DESC`;

function classify(r) {
  const remark = (r.review_status || r.sheet_remark || '').trim();   // status wins; legacy remark fallback
  // Raw `status` = 'Send intro' specifically (NOT the legacy sheet_remark fallback) — this is what the
  // enrichment pipeline keys off, so the "For enrichment" bucket uses it, not the merged `review`.
  const statusSendIntro = (r.review_status || '').trim().toLowerCase() === REMARK_SEND.toLowerCase();
  let review;
  if (remark.toLowerCase() === REMARK_SEND.toLowerCase()) review = 'send';
  else if (remark) review = 'skip';                 // 'skip' (or legacy '5A')
  else if (r.is_processed) review = 'processed';
  else review = 'pending';
  const name = [r.poc_firstname, r.poc_lastname].map((s) => (s || '').trim()).filter(Boolean).join(' ');
  return {
    id: r.id,
    leadType: r.lead_type || '',
    org: r.org || '',
    name,
    role: r.poc_role || '',
    email: r.email || '',
    speaker: r.speaker || '',
    event: r.event || '',
    subject: r.subject || '',
    source: r.source_table || '',
    foundAt: r.found_at,
    introEmailAt: r.intro_email_at || null,         // email_1st_date_sent — set when the batch mailer sends the intro
    review,                                         // pending | send | skip | processed (tag, for pills)
    statusSendIntro,                                // raw status = 'Send intro' (For-enrichment source)
    processed: !!r.is_processed,                    // the batch mailer has run — lead leaves the tab
    loggedForDispatch: !!r.is_logged_for_dispatch,  // queued into the cold-lead dispatch log
    aiVerified: !!r.ai_verified,                    // email is in ai_verified_cold_leads (with a thread_id)
    hunterConfidence: r.hunter_confidence == null ? null : Number(r.hunter_confidence), // Hunter score 0–100 when an email was found
    hunterEnrichedAt: r.hunter_enriched_at || null, // Hunter enrichment has run (email found or not)
    manualEnrichedAt: r.manual_enriched_at || null, // a reviewer manually added the email
    manuallyEnrichedBy: r.manually_enriched_by || null,
    remark,
    reviewedBy: r.reviewed_by || null,
    reviewedAt: r.reviewed_at || null,
  };
}

export async function getAlternateLeads() {
  if (!supabaseConfigured()) {
    return { asOf: new Date().toISOString(), meta: { status: 'pending', source: SRC, note: 'Supabase not configured (set SUPABASE_DB_URL).' }, cards: {}, leads: [] };
  }
  const leads = (await q(SQL, [])).map(classify);
  // Cold-outreach outcomes from the verified-leads table, matched by email to cold alternate
  // leads: bounced (status '10A') and responded (status '8A').
  const outcome = await q(
    `SELECT
       count(*) FILTER (WHERE status = '10A') AS bounced,
       count(*) FILTER (WHERE status = '8A')  AS responded
     FROM public.ai_verified_cold_leads
     WHERE email IN (SELECT email FROM public.alternate_leads WHERE lead_type = 'cold')`,
    []
  );
  const bouncedCold = Number(outcome[0] && outcome[0].bounced) || 0;
  const respondedCold = Number(outcome[0] && outcome[0].responded) || 0;
  // Social-media intros sent: scraped soc-med lead records whose email is an approved
  // 'soc med' alternate lead (status OR legacy sheet_remark = 'Send intro').
  const socMed = await q(
    `SELECT count(*) AS sent
       FROM public.ai_scraped_soc_med_leads
      WHERE email IN (
        SELECT email FROM public.alternate_leads
         WHERE lead_type = 'soc med' AND (status = 'Send intro' OR sheet_remark = 'Send intro')
      )`,
    []
  );
  const socMedIntroSent = Number(socMed[0] && socMed[0].sent) || 0;
  // Social-media outreach outcomes from the scraped soc-med table, matched by email to any
  // alternate lead: bounced (status '10A') and responded (status '8A').
  const socMedOutcome = await q(
    `SELECT
       count(*) FILTER (WHERE status = '10A') AS bounced,
       count(*) FILTER (WHERE status = '8A')  AS responded
     FROM public.ai_scraped_soc_med_leads
     WHERE email IN (SELECT email FROM public.alternate_leads)`,
    []
  );
  const socMedBounced = Number(socMedOutcome[0] && socMedOutcome[0].bounced) || 0;
  const socMedResponded = Number(socMedOutcome[0] && socMedOutcome[0].responded) || 0;
  const count = (f) => leads.filter(f).length;
  const total = leads.length;
  const pending = count((l) => l.review === 'pending');
  const send = count((l) => l.review === 'send');
  const skip = count((l) => l.review === 'skip');
  const decided = send + skip;
  const pendingLeads = leads.filter((l) => l.review === 'pending');
  return {
    asOf: new Date().toISOString(),
    meta: { status: 'live', source: SRC },
    cards: {
      total, pending, send, skip, bouncedCold, respondedCold, socMedIntroSent, socMedResponded, socMedBounced,
      sendRate: decided > 0 ? Math.round((send / decided) * 1000) / 10 : null,
      pendingOrgs: new Set(pendingLeads.map((l) => l.org).filter(Boolean)).size,
      pendingCold: pendingLeads.filter((l) => l.leadType === 'cold').length,
      pendingSocMed: pendingLeads.filter((l) => l.leadType === 'soc med').length,
      oldestPending: pendingLeads.length ? pendingLeads[pendingLeads.length - 1].foundAt : null,
    },
    leads,
  };
}

/** Set (decision 'send'|'skip') or reset (decision null) one lead's review. Returns the new remark. */
export async function setAlternateLeadReview(id, decision, by) {
  const remark = decision === 'send' ? REMARK_SEND : decision === 'skip' ? REMARK_SKIP : null;
  // Editable until the lead is actually in flight: once the intro email has been sent
  // (email_1st_date_sent) it's locked, and once it's enriched WITH an email found (For dispatch,
  // is_processed + email) it's locked. Enrichment-stage leads (no email yet) stay editable even
  // when is_processed is set — e.g. the dead-ends enrichment couldn't find an address for, which
  // Liv may want to Skip.
  const rows = await q(
    `UPDATE public.alternate_leads SET status = $2, sheet_remark = NULL
       WHERE id = $1 AND email_1st_date_sent IS NULL AND (is_processed IS NULL OR email IS NULL) RETURNING id`,
    [id, remark]
  );
  if (!rows.length) return null;
  await q(
    `INSERT INTO public.alternate_leads_review_log (lead_id, decision, action, set_by) VALUES ($1, $2, $3, $4)`,
    [id, remark, remark ? 'set' : 'reset', by]
  );
  return { id, remark, review: decision || 'pending', reviewedBy: remark ? by : null, reviewedAt: remark ? new Date().toISOString() : null };
}

// Basic email shape check — authoritative validation for the manual-enrichment
// input (the client checks too, but never trust it).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(s) { return typeof s === 'string' && EMAIL_RE.test(s.trim()); }

/**
 * Manually set an email on a For-manual-enrichment lead (one Hunter couldn't
 * find an address for). Writes the email IN PLACE plus who did it and when;
 * only applies while the lead is still approved and has no email, so it never
 * overwrites an address that arrived in the meantime. Returns the updated fields.
 */
export async function setAlternateLeadManualEmail(id, email, by) {
  const clean = String(email || '').trim();
  if (!isValidEmail(clean)) return { error: 'invalid-email' };
  const rows = await q(
    `UPDATE public.alternate_leads
        SET email = $2, manual_enrichment_datetime = now(), manually_enriched_by = $3
      WHERE id = $1 AND status = $4 AND email IS NULL RETURNING id, manual_enrichment_datetime`,
    [id, clean, by, REMARK_SEND]
  );
  if (!rows.length) return null;
  return { id, email: clean, manualEnrichedAt: rows[0].manual_enrichment_datetime, manuallyEnrichedBy: by };
}

// ---------------------------------------------------------------------------
// Hunter.io enrichment — the "Enrich" action on the For-enrichment bucket.
//
// A lead is enrichable while it is approved for the intro (status = 'Send intro')
// and still has no email. We look the email up from the company name + person
// name, then write back IN PLACE (never overwriting an email that already
// exists). Every lead Hunter actually processes is stamped with
// hunter_enrichment_datetime — whether or not an email was found — so it leaves
// the For-enrichment queue and is never charged twice.
// ---------------------------------------------------------------------------

/** Remaining Hunter search credits (or { configured:false } when no key is set). */
export async function getAlternateEnrichCredits() {
  if (!hunterConfigured()) return { configured: false };
  const acct = await getHunterAccount();
  return { configured: true, ...acct };
}

/**
 * Enrich the given lead ids via Hunter.io. Only ids that are still enrichable
 * (status 'Send intro', no email) are processed; the rest are ignored. Caps the
 * batch at the remaining credit count. Returns per-lead results plus the
 * post-run credit balance.
 */
export async function enrichAlternateLeads(ids, _by) {
  const wanted = (Array.isArray(ids) ? ids : [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!wanted.length) return { results: [], processed: 0, credits: await getHunterAccount() };

  // Re-check eligibility server-side (don't trust the client) — this also fixes
  // the enrichment set and the names/company we send to Hunter.
  const eligible = await q(
    `SELECT id, org, poc_firstname, poc_lastname
       FROM public.alternate_leads
      WHERE id = ANY($1::bigint[]) AND status = $2 AND email IS NULL
      ORDER BY COALESCE(datetime_logged, created_at) DESC, id DESC`,
    [wanted, REMARK_SEND]
  );
  if (!eligible.length) return { results: [], processed: 0, credits: await getHunterAccount() };

  const { remaining } = await getHunterAccount();
  if (eligible.length > remaining) {
    const err = new Error(
      `You selected ${eligible.length} lead(s) but only ${remaining} Hunter credit(s) remain. Unselect at least ${eligible.length - remaining}.`
    );
    err.code = 'INSUFFICIENT_CREDITS';
    throw err;
  }

  const results = [];
  for (const lead of eligible) {
    try {
      const { email, score } = await findEmail({
        company: lead.org,
        firstName: lead.poc_firstname,
        lastName: lead.poc_lastname,
      });
      if (email) {
        // In-place update; never clobber an email set in the meantime.
        const rows = await q(
          `UPDATE public.alternate_leads
              SET email = $2, hunter_confidence = $3, hunter_enrichment_datetime = now()
            WHERE id = $1 AND email IS NULL RETURNING id`,
          [lead.id, email, score]
        );
        results.push({ id: lead.id, found: !!rows.length, email: rows.length ? email : null, score });
      } else {
        await q(
          `UPDATE public.alternate_leads
              SET hunter_enrichment_datetime = now()
            WHERE id = $1 AND email IS NULL`,
          [lead.id]
        );
        results.push({ id: lead.id, found: false, email: null, score: null });
      }
    } catch (err) {
      // A bad/unauthorised key fails every lead — abort loudly rather than
      // silently stamping rows. Rate limits: stop and leave the rest untouched.
      if (err.status === 401 || err.status === 403) throw err;
      results.push({ id: lead.id, found: false, email: null, score: null, error: err.message });
      if (err.status === 429) break;
    }
  }
  const found = results.filter((r) => r.found).length;
  return { results, processed: results.length, found, credits: await getHunterAccount() };
}
