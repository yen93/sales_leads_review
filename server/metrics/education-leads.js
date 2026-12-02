// Education Leads — Liv's review queue for the org-level education prospects the
// discovery finder scrapes (replaces the old "Liv's Remark" column in the
// ai_scraped_educ_leads Google Sheet).
//
// Source: public.auto_found_educ_leads (plain SELECT). A lead is FOR REVIEW while
// status = 'new' (the finder's default). Reviewing writes `status`:
//   'Send intro' = approved for outreach · 'skip' = not pursued · 'new' = reset/for-review.
// The daily discovery run only upserts BRAND-NEW orgs (it dedups against existing
// org_name_norm), so a review written here is never overwritten.

import { q, supabaseConfigured } from '../providers/supabase.js';
import { findEmail, getHunterAccount, hunterConfigured } from '../providers/hunter.js';

const SRC = 'Supabase → auto_found_educ_leads';
export const REMARK_SEND = 'Send intro';
export const REMARK_SKIP = 'skip';

// Only surface leads that have been enriched with a point of contact (poc_*). An org
// with no POC yet isn't ready to review, so it's excluded entirely.
const POC_PRESENT =
  `coalesce(nullif(btrim(l.poc_firstname),''), nullif(btrim(l.poc_lastname),''), nullif(btrim(l.poc_role),'')) is not null`;

const SQL = `
  SELECT
    l.id, l.org_name, l.school_or_association, l.country, l.region, l.website,
    l.domain, l.category, l.sector, l.status,
    l.poc_firstname, l.poc_lastname, l.poc_role,
    l.poc_email, l.outreach_status, l.thread_id, l.enrichment_date,
    l.hunter_confidence, l.hunter_enrichment_datetime AS hunter_enriched_at,
    l.manual_enrichment_datetime AS manual_enriched_at, l.manually_enriched_by,
    COALESCE(l.created_at, l.updated_at) AS found_at,
    rv.set_by AS reviewed_by, rv.created_at AS reviewed_at
  FROM public.auto_found_educ_leads l
  LEFT JOIN LATERAL (
    SELECT set_by, created_at FROM public.auto_found_educ_leads_review_log g
    WHERE g.lead_id = l.id AND g.action = 'set' ORDER BY g.created_at DESC LIMIT 1
  ) rv ON TRUE
  WHERE ${POC_PRESENT}
  ORDER BY COALESCE(l.created_at, l.updated_at) DESC, l.id DESC`;

function classify(r) {
  const st = (r.status || '').trim();
  let review;
  if (st.toLowerCase() === REMARK_SEND.toLowerCase()) review = 'send';
  else if (st && st.toLowerCase() !== 'new') review = 'skip';   // any non-'new', non-'Send intro' value = skipped
  else review = 'pending';
  const pocName = [r.poc_firstname, r.poc_lastname].map((s) => (s || '').trim()).filter(Boolean).join(' ');
  return {
    id: r.id,
    org: r.org_name || '',
    kind: (r.school_or_association || '').trim().toLowerCase() || 'unknown',  // 'school' | 'association'
    country: r.country || '',
    region: r.region || '',
    website: r.website || '',
    domain: r.domain || '',
    category: r.category || '',
    sector: r.sector || '',
    pocName,
    pocRole: (r.poc_role || '').trim(),
    pocEmail: (r.poc_email || '').trim(),             // found by enrichment → mailable (For dispatch)
    outreachStatus: (r.outreach_status || '').trim(), // outreach lifecycle code (e.g. 1B/8A/10A) once the intro is sent; 'send intro' = queued for dispatch
    threadId: (r.thread_id || '').trim() || null,     // a Gmail thread exists → the intro has been sent (intro-sent marker)
    enrichmentDate: r.enrichment_date || null,
    hunterConfidence: r.hunter_confidence == null ? null : Number(r.hunter_confidence), // Hunter score 0–100 when an email was found
    hunterEnrichedAt: r.hunter_enriched_at || null,   // Hunter enrichment has run (email found or not)
    manualEnrichedAt: r.manual_enriched_at || null,   // a reviewer manually added the email
    manuallyEnrichedBy: r.manually_enriched_by || null,
    foundAt: r.found_at,
    review,                                           // pending | send | skip (tag, for pills)
    reviewedBy: r.reviewed_by || null,
    reviewedAt: r.reviewed_at || null,
  };
}

export async function getEducationLeads() {
  if (!supabaseConfigured()) {
    return { asOf: new Date().toISOString(), meta: { status: 'pending', source: SRC, note: 'Supabase not configured (set SUPABASE_DB_URL).' }, cards: {}, leads: [] };
  }
  const leads = (await q(SQL, [])).map(classify);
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
      total, pending, send, skip,
      sendRate: decided > 0 ? Math.round((send / decided) * 1000) / 10 : null,
      schools: leads.filter((l) => l.kind === 'school').length,
      associations: leads.filter((l) => l.kind === 'association').length,
      pendingRegions: new Set(pendingLeads.map((l) => l.region).filter(Boolean)).size,
      oldestPending: pendingLeads.length ? pendingLeads[pendingLeads.length - 1].foundAt : null,
    },
    leads,
  };
}

/** Set (decision 'send'|'skip') or reset (decision null) one lead's review. Returns the new state. */
export async function setEducationLeadReview(id, decision, by) {
  // status is NOT NULL on auto_found_educ_leads; a reset restores the finder's default 'new'.
  const status = decision === 'send' ? REMARK_SEND : decision === 'skip' ? REMARK_SKIP : 'new';
  const logged = decision === 'send' ? REMARK_SEND : decision === 'skip' ? REMARK_SKIP : null;
  // Editable until the intro is actually sent (a Gmail thread_id exists); enrichment- and
  // dispatch-stage 'Send intro' leads stay editable so a reviewer can still change/undo a decision.
  const rows = await q(
    `UPDATE public.auto_found_educ_leads SET status = $2, updated_at = now()
       WHERE id = $1 AND thread_id IS NULL RETURNING id`,
    [id, status]
  );
  if (!rows.length) return null;
  await q(
    `INSERT INTO public.auto_found_educ_leads_review_log (lead_id, decision, action, set_by) VALUES ($1, $2, $3, $4)`,
    [id, logged, logged ? 'set' : 'reset', by]
  );
  return { id, review: decision || 'pending', reviewedBy: logged ? by : null, reviewedAt: logged ? new Date().toISOString() : null };
}

// Basic email shape check — authoritative validation for the manual-enrichment input.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(s) { return typeof s === 'string' && EMAIL_RE.test(s.trim()); }

/**
 * Manually set the contact email on a For-manual-enrichment lead (one Hunter
 * couldn't find an address for). Writes poc_email IN PLACE plus who/when; only
 * applies while the org is still approved and has no email, so it never
 * overwrites an address that arrived meanwhile.
 */
export async function setEducationLeadManualEmail(id, email, by) {
  const clean = String(email || '').trim();
  if (!isValidEmail(clean)) return { error: 'invalid-email' };
  const rows = await q(
    `UPDATE public.auto_found_educ_leads
        SET poc_email = $2, manual_enrichment_datetime = now(), manually_enriched_by = $3, updated_at = now()
      WHERE id = $1 AND status = $4 AND poc_email IS NULL RETURNING id, manual_enrichment_datetime`,
    [id, clean, by, REMARK_SEND]
  );
  if (!rows.length) return null;
  return { id, pocEmail: clean, manualEnrichedAt: rows[0].manual_enrichment_datetime, manuallyEnrichedBy: by };
}

// ---------------------------------------------------------------------------
// Hunter.io enrichment — the "Enrich" action on the For-enrichment bucket.
// A lead is enrichable while it is approved (status 'Send intro') and has no
// poc_email. Education rows carry a real domain, so we look the email up from
// domain + person name (far more reliable than company name). Every lead Hunter
// processes is stamped with hunter_enrichment_datetime — found or not — so it
// leaves the For-enrichment queue and is never charged twice.
// ---------------------------------------------------------------------------

/** Remaining Hunter search credits (or { configured:false } when no key is set). */
export async function getEducationEnrichCredits() {
  if (!hunterConfigured()) return { configured: false };
  const acct = await getHunterAccount();
  return { configured: true, ...acct };
}

/**
 * Enrich the given education lead ids via Hunter.io. Only ids still enrichable
 * (status 'Send intro', no poc_email) are processed; the rest are ignored.
 * Caps the batch at the remaining credit count.
 */
export async function enrichEducationLeads(ids, _by) {
  const wanted = (Array.isArray(ids) ? ids : [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!wanted.length) return { results: [], processed: 0, credits: await getHunterAccount() };

  const eligible = await q(
    `SELECT id, org_name, domain, poc_firstname, poc_lastname
       FROM public.auto_found_educ_leads
      WHERE id = ANY($1::bigint[]) AND status = $2 AND poc_email IS NULL
      ORDER BY COALESCE(created_at, updated_at) DESC, id DESC`,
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
    const firstName = (lead.poc_firstname || '').trim();
    const lastName = (lead.poc_lastname || '').trim();
    try {
      // Without a person name Hunter can't search — stamp it (no credit spent) so
      // it moves to manual enrichment.
      if (!firstName && !lastName) {
        await q(`UPDATE public.auto_found_educ_leads SET hunter_enrichment_datetime = now(), updated_at = now() WHERE id = $1 AND poc_email IS NULL`, [lead.id]);
        results.push({ id: lead.id, found: false, email: null, score: null });
        continue;
      }
      const { email, score } = await findEmail({ domain: (lead.domain || '').trim() || null, company: lead.org_name, firstName, lastName });
      if (email) {
        const rows = await q(
          `UPDATE public.auto_found_educ_leads
              SET poc_email = $2, hunter_confidence = $3, hunter_enrichment_datetime = now(), updated_at = now()
            WHERE id = $1 AND poc_email IS NULL RETURNING id`,
          [lead.id, email, score]
        );
        results.push({ id: lead.id, found: !!rows.length, email: rows.length ? email : null, score });
      } else {
        await q(`UPDATE public.auto_found_educ_leads SET hunter_enrichment_datetime = now(), updated_at = now() WHERE id = $1 AND poc_email IS NULL`, [lead.id]);
        results.push({ id: lead.id, found: false, email: null, score: null });
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403) throw err;
      results.push({ id: lead.id, found: false, email: null, score: null, error: err.message });
      if (err.status === 429) break;
    }
  }
  const found = results.filter((r) => r.found).length;
  return { results, processed: results.length, found, credits: await getHunterAccount() };
}
