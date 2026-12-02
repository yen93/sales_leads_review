// Hunter.io provider — powers the "Enrich" action on the Alternate Leads queue.
//
// Two calls are used:
//   • getHunterAccount()  → how many search credits remain (shown in the modal).
//   • findEmail(...)      → company name + person name → best-guess email + score.
//
// The Alternate Leads table has no website/domain column, only `org` (company
// name), so we use Hunter's Email Finder with the `company` parameter (Hunter
// resolves it to a domain internally) plus first/last name.
//
// Node 20+ provides a global `fetch`, so there is no HTTP dependency to add.

import { config, hasSource } from '../config.js';

const BASE = 'https://api.hunter.io/v2';

export function hunterConfigured() {
  return hasSource('hunter');
}

function hunterError(json, status) {
  const detail = json && json.errors && json.errors[0] && json.errors[0].details;
  const err = new Error(detail || `Hunter.io request failed (HTTP ${status}).`);
  err.status = status;
  return err;
}

/**
 * Current search-credit usage for the account. Email Finder draws from the
 * "searches" pool. remaining = available − used (never negative).
 */
export async function getHunterAccount() {
  if (!hunterConfigured()) throw new Error('HUNTER_API_KEY is not set');
  const res = await fetch(`${BASE}/account?api_key=${encodeURIComponent(config.hunter.apiKey)}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw hunterError(json, res.status);
  const s = (json.data && json.data.requests && json.data.requests.searches) || {};
  const used = Number(s.used) || 0;
  const available = Number(s.available) || 0;
  return {
    used,
    available,
    remaining: Math.max(0, available - used),
    plan: (json.data && json.data.plan_name) || null,
    resetDate: (json.data && json.data.reset_date) || null,
  };
}

/**
 * Look up the most likely email for a person at a company.
 * Returns { email: string|null, score: number|null }. A 2xx with a null email
 * means Hunter had no confident match (not an error).
 */
export async function findEmail({ domain, company, firstName, lastName }) {
  if (!hunterConfigured()) throw new Error('HUNTER_API_KEY is not set');
  const params = new URLSearchParams({ api_key: config.hunter.apiKey });
  // A real domain is the most reliable lookup key; fall back to the company name.
  if (domain) params.set('domain', domain);
  else if (company) params.set('company', company);
  if (firstName) params.set('first_name', firstName);
  if (lastName) params.set('last_name', lastName);
  const res = await fetch(`${BASE}/email-finder?${params.toString()}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw hunterError(json, res.status);
  const d = json.data || {};
  return {
    email: d.email || null,
    score: d.score == null ? null : Number(d.score),
  };
}
