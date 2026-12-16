/* ============================================================================
   MAG Metrics Dashboard — shared front-end logic (plain JS, no build step).
   Loaded by every dashboard page. Handles login/auth, data fetching,
   formatting, the shared top bar / tabs / date-range toggle, theme, and
   Chart.js helpers. Page-specific rendering lives in each *.html file.
   ============================================================================ */

/* ---------- Auth / token ---------- */
var TOKEN_KEY = 'mag_token';
function getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
function setToken(t) { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch (e) {} }

function currentUser() {
  var t = getToken();
  if (!t) return null;
  try {
    var p = JSON.parse(atob(t.split('.')[1]));
    if (p.exp && p.exp * 1000 < Date.now()) return null; // expired
    return { id: p.sub, email: p.email, name: p.name, role: p.role };
  } catch (e) { return null; }
}

function logout() { setToken(null); window.location.href = 'login.html'; }

/* ---------- Restricted (partner) access ----------
   Some accounts (e.g. @simpledigital.net.au) sign in with role 'restricted' and
   may view ONLY the pages in RESTRICTED_PAGES (Leads & Bookings + ROAS). The server
   is the real gate (it 403s every other API); this just keeps the UI honest — lands
   them on the right page, redirects them off any other page, hides the full cross-page
   navigation, and (when more than one page is allowed) shows a slim switcher. */
var RESTRICTED_PAGES = ['leads_bookings.html', 'roas.html'];
var RESTRICTED_PAGE_LABELS = { 'leads_bookings.html': 'Leads & Bookings', 'roas.html': 'ROAS' };
function isRestrictedUser() { var u = currentUser(); return !!(u && u.role === 'restricted'); }
/** Where a signed-in user should land. Restricted (partner) accounts have no page
    here — they land on a lead page and initPage() immediately signs them out. */
function landingPage() { return 'alternate_leads.html'; }
/** The current page's file name (e.g. 'leads_bookings.html'; '' for '/'). */
function currentPageName() { return (window.location.pathname || '').split('/').pop() || ''; }
/** True iff the signed-in user may view `page` (non-restricted users may view all). */
function pageAllowedForUser(page) {
  if (!isRestrictedUser()) return true;
  return RESTRICTED_PAGES.indexOf(page) !== -1;
}
/* Restricted users have the full nav hidden; when they have more than one allowed
   page, inject a slim switcher into the top bar so they can move between them.
   Inline-styled on purpose — app.css is not cache-busted, so we don't rely on a new
   class reaching returning visitors. */
function renderRestrictedNav() {
  if (!isRestrictedUser() || RESTRICTED_PAGES.length < 2) return;
  var bar = document.querySelector('.topbar');
  if (!bar || bar.querySelector('.restricted-nav')) return;
  var cur = currentPageName();
  var nav = document.createElement('nav');
  nav.className = 'restricted-nav';
  nav.style.cssText = 'display:flex;gap:6px;margin-left:18px;';
  RESTRICTED_PAGES.forEach(function (p) {
    var a = document.createElement('a');
    a.href = p;
    a.textContent = RESTRICTED_PAGE_LABELS[p] || p;
    var active = (p === cur);
    a.style.cssText =
      'padding:6px 12px;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;' +
      'color:' + (active ? '#fff' : 'var(--muted,#64748b)') + ';' +
      'background:' + (active ? 'var(--accent,#4f46e5)' : 'transparent') + ';';
    nav.appendChild(a);
  });
  var brand = bar.querySelector('.brand');
  if (brand && brand.nextSibling) bar.insertBefore(nav, brand.nextSibling);
  else bar.appendChild(nav);
}

/** Redirect to login if not signed in. Call at the top of each protected page. */
function requireLogin() {
  if (!currentUser()) { window.location.href = 'login.html'; return false; }
  return true;
}

/* ---------- API ---------- */
// Step 1 of sign-in: email a short code to the address.
function apiRequestCode(email) {
  return fetch('/api/request-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email }),
  }).then(function (res) {
    return res.json().then(function (data) {
      if (!res.ok) throw new Error(data.error || 'Could not send code');
      return data;
    });
  });
}

// Step 2 of sign-in: exchange the code for a token ({ token, user }).
function apiVerifyCode(email, code) {
  return fetch('/api/verify-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email, code: code }),
  }).then(function (res) {
    return res.json().then(function (data) {
      if (!res.ok) throw new Error(data.error || 'Sign-in failed');
      return data;
    });
  });
}

// GET any authenticated JSON endpoint (adds the Bearer token, logs out on 401).
function fetchJSON(path) {
  return fetch(path, {
    headers: { Authorization: 'Bearer ' + getToken() },
  }).then(function (res) {
    if (res.status === 401) { logout(); throw new Error('Session expired'); }
    return res.json().then(function (data) {
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
    });
  });
}

function fetchMetrics(area, range) {
  return fetchJSON('/api/metrics/' + area + '?range=' + encodeURIComponent(range));
}

// POST JSON to an authenticated endpoint (adds the Bearer token, logs out on 401).
function postJSON(path, body) {
  return fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + getToken(),
    },
    body: JSON.stringify(body || {}),
  }).then(function (res) {
    if (res.status === 401) { logout(); throw new Error('Session expired'); }
    return res.json().then(function (data) {
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
    });
  });
}

/* ---------- Formatting ---------- */
var _aud = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });
var _num = new Intl.NumberFormat('en-AU');
function fmt(value, unit) {
  if (value === null || value === undefined) return '—';
  if (unit === 'currency') return _aud.format(value);
  if (unit === 'text') return esc(value);
  if (unit === 'percent') return value + '%';
  if (unit === 'hours') return value + 'h';
  if (unit === 'rating') return value + '★';
  return _num.format(value);
}
function fmtDelta(d) { return (d > 0 ? '+' : '') + d + '%'; }
function shortDate(iso) {
  var d = new Date(iso);
  return d.toLocaleDateString('en-AU', { day: '2-digit', month: 'short' });
}
// Month label from a 'YYYY-MM' bucket.
function monthLabel(ym) {
  if (!ym) return '';
  var p = ym.split('-');
  return new Date(Date.UTC(+p[0], +p[1] - 1, 1)).toLocaleDateString('en-AU', { month: 'short', year: '2-digit' });
}
// Week label from a 'YYYY-MM-DD' (ISO week start).
function weekLabel(iso) { return shortDate(iso); }
// Full date "12 Feb 2026" (empty string for null/invalid).
function fmtDate(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' });
}

/* ---------- Theme ---------- */
var THEME_KEY = 'mag_theme';
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
}
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') || 'light';
}
function toggleTheme() {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  if (typeof window.onThemeChange === 'function') window.onThemeChange();
}
// Read the resolved theme colors (from CSS variables) for charts.
function themeColors() {
  var s = getComputedStyle(document.documentElement);
  var g = function (n) { return s.getPropertyValue(n).trim(); };
  return {
    text: g('--text'), muted: g('--text-muted'), grid: g('--grid'),
    surface: g('--surface'), border: g('--border'), accent: g('--accent'),
  };
}
// Categorical palette for charts (edit to rebrand).
var PALETTE = ['#3b6ef0', '#7c5cff', '#17a673', '#f0a63b', '#e2483d'];

/* ---------- Shared date range (persists across pages) ---------- */
var RANGE_KEY = 'mag_range';
function getRange() { try { return localStorage.getItem(RANGE_KEY) || '12m'; } catch (e) { return '12m'; } }
function setRange(r) { try { localStorage.setItem(RANGE_KEY, r); } catch (e) {} }

/* ---------- meta chips (source + "needs setup") ---------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
  return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

// Small chips describing a metric/section's provenance and readiness.
// The data source is tucked behind a small info icon (hover/focus to reveal)
// instead of a loud always-on chip.
function srcInfo(source) {
  if (!source) return '';
  var s = esc(source);
  return '<span class="src-info" tabindex="0" role="button" aria-label="Data source: ' + s + '">' +
    '<svg class="src-info-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">' +
    '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<rect x="7.15" y="6.7" width="1.7" height="5" rx="0.85" fill="currentColor"/>' +
    '<circle cx="8" cy="4.2" r="1.05" fill="currentColor"/></svg>' +
    '<span class="src-tip"><span class="src-tip-label">Source</span>' + s + '</span>' +
    '</span>';
}

function metaChips(meta) {
  if (!meta) return '';
  var out = '';
  if (meta.source) out += srcInfo(meta.source);
  if (meta.status === 'pending') out += '<span class="chip warn" title="' + esc(meta.note) + '">needs setup</span>';
  else if (meta.status === 'partial') out += '<span class="chip partial" title="' + esc(meta.note) + '">partial</span>';
  return out;
}

// ── Info tool (THE standard, promoted from the ROI/ROAS tabs) ───────────────
// ONE ⓘ icon per card / table / chart that reveals a hover/focus card saying
// WHAT the widget is (desc) and WHERE it comes from (source). This is the single
// place provenance + a plain-language description live — never print either in the
// widget body itself (see DESIGN_GUIDE §6). Reuses the global .src-info/.src-tip CSS.
// Either part may be empty; returns '' if both are.
function infoTip(desc, source) {
  desc = desc || ''; source = source || '';
  if (!desc && !source) return '';
  var tip = desc ? esc(desc) : '';
  if (source) {
    tip += '<span class="src-tip-label"' + (desc ? ' style="margin-top:6px"' : '') +
      '>Source</span>' + esc(source);
  }
  var aria = desc || ('Data source: ' + source);
  return '<span class="src-info" tabindex="0" role="button" aria-label="' + esc(aria) + '">' +
    '<svg class="src-info-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">' +
    '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<rect x="7.15" y="6.7" width="1.7" height="5" rx="0.85" fill="currentColor"/>' +
    '<circle cx="8" cy="4.2" r="1.05" fill="currentColor"/></svg>' +
    '<span class="src-tip">' + tip + '</span></span>';
}

// Fill every `<span class="head-info" data-info="…" data-src="…">` placeholder with
// an infoTip (description from data-info, source from data-src; either optional).
// Call once after the static markup is in the DOM. Skips already-filled spans so it's
// safe to re-run. Pass a root element to scope it.
function fillHeadInfo(root) {
  (root || document).querySelectorAll('.head-info').forEach(function (el) {
    if (el.querySelector('.src-info')) return;              // already filled
    var html = infoTip(el.getAttribute('data-info') || '', el.getAttribute('data-src') || '');
    if (html) el.innerHTML = html;
  });
}

// Render "needs setup" placeholder body into a card element (returns true if it did).
function renderPendingBody(elId, meta) {
  var el = document.getElementById(elId);
  if (!el) return false;
  el.innerHTML = '<div class="needs-setup"><strong>Needs setup</strong><span>' +
    esc(meta && meta.note ? meta.note : 'This metric isn’t connected yet.') + '</span></div>';
  return true;
}

/* ---------- KPI + table rendering helpers ---------- */
// cards: [{ label, metric:{value,unit,delta,meta}, invert?, sub? }]  (sub = optional small text under the value)
function renderKpis(containerId, cards) {
  var html = cards.map(function (c) {
    var m = c.metric || {};
    var pending = m.meta && m.meta.status === 'pending';
    var deltaClass = m.delta === 0 || m.delta == null ? '' : (c.invert ? m.delta < 0 : m.delta > 0) ? 'pos' : 'neg';
    var deltaHtml = (pending || m.delta === 0 || m.delta == null) ? '' :
      '<div class="delta ' + deltaClass + '">' + fmtDelta(m.delta) + ' vs. prior</div>';
    var subHtml = (!pending && c.sub) ? '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(c.sub) + '</div>' : '';
    var note = (m.meta && m.meta.note) ? ' title="' + esc(m.meta.note) + '"' : '';
    return '<div class="kpi"' + note + '><div class="label">' + esc(c.label) + '</div>' +
      '<div class="value">' + (pending ? '—' : fmt(m.value, m.unit)) + '</div>' + subHtml +
      deltaHtml + '<div class="chips" style="margin-top:8px">' + metaChips(m.meta) + '</div></div>';
  }).join('');
  document.getElementById(containerId).innerHTML = html;
}

/* Build a simple HTML table. columns: [{key,label,unit,pill}] */
function renderTable(containerId, rows, columns) {
  var thead = '<tr>' + columns.map(function (c) {
    return '<th class="' + (c.unit && c.unit !== 'text' ? 'num' : '') + '">' + c.label + '</th>';
  }).join('') + '</tr>';
  var tbody = rows.map(function (row) {
    return '<tr>' + columns.map(function (c) {
      var v = row[c.key];
      if (c.render) return '<td class="' + (c.unit && c.unit !== 'text' ? 'num' : '') + '">' + c.render(v, row) + '</td>';
      var cls = (c.unit && c.unit !== 'text') ? 'num' : '';
      return '<td class="' + cls + '">' + (c.unit ? fmt(v, c.unit) : v) + '</td>';
    }).join('') + '</tr>';
  }).join('');
  document.getElementById(containerId).innerHTML =
    '<table class="data"><thead>' + thead + '</thead><tbody>' + tbody + '</tbody></table>';
}

/* Marketing head section (area title + framing question + "layout only" badge),
   shown above the sub-tab bar on the Marketing Overview and its sub-tab pages.
   Injected just before #marketingNav so every page shares one definition.
   Single source of truth for the head text/badge — call once per page. */
/* Shared Marketing head: the "Marketing" department h1, injected just before
   #marketingNav so it shows on every Marketing sub-tab. Pass live=true on
   pages whose data is LIVE to omit the amber "Sample data — layout only" badge
   (it would mislead there). */
function renderMarketingHead(live) {
  var nav = document.getElementById('marketingNav');
  if (!nav || document.getElementById('marketingHead')) return;
  var head = document.createElement('div');
  head.className = 'mkt-head';
  head.id = 'marketingHead';
  head.innerHTML =
    '<div><h1>Marketing</h1></div>' +
    (live ? '' : '<span class="mkt-sample">Sample data — layout only</span>');
  nav.parentNode.insertBefore(head, nav);
}

/* Marketing sub-tab bar (horizontal). Fills #marketingNav on the Marketing page
   and its sub-pages. The primary sections show inline; the existing live tools
   live under a "More" dropdown. `active` is the current page's key (it may be a
   "More" item, in which case the More button is marked active).
   Single source of truth for the sub-nav list. */
function renderMarketingSidebar(active) {
  var el = document.getElementById('marketingNav');
  if (!el) return;
  // Primary sub-tabs (shown inline).
  var main = [
    ['overview',       'Overview',          'marketing.html'],
    ['roi',            'ROI',               'roi.html'],
    ['roas',           'ROAS',              'roas.html'],
    ['email-partners', 'Outreach Campaign', 'email_partners.html'],
    ['website-search',  'Website & Search',  'website_search.html'],
    ['social-platforms','Social Platforms',  'social_platforms.html'],
    ['edm',             'EDM',               'edm.html'],
  ];
  // "More" dropdown — the remaining Marketing tools.
  // A 4th element `true` HIDES the tab from the dropdown (kept here, not deleted,
  // so it can be re-enabled by removing the flag). Hidden pages stay reachable by URL.
  var more = [
    ['content-social', 'Content & Social',      'content_social.html', true],
    ['leads-bookings', 'Leads & Bookings',      'leads_bookings.html'],
    ['spend-roi',      'Spend & ROI',           'spend_roi.html', true],
    ['nurture-events', 'Nurture & Events',      'nurture_events.html'],
    ['monthly-log',    'Monthly Log',           'monthly_log.html', true],
    ['adplatforms',    'Ad Platforms',          'ad_platforms.html'],
    ['leads',          'Lead Tracker',          'ac_contact_sources.html'],
    ['calendly',       'Calendly-AC Sync',      'new_paid_leads_tracking.html'],
    ['ga4-agent',      'GA4 Agent',             'ga4_agent.html'],
    ['historical',     'Historical Paid Leads', 'historical_paid_leads.html'],
    ['collab-leads',   'Collaboration Leads',   'collaboration_leads.html'],
    ['td-sync',        'Time Doctor Sync',      'td_sync.html'],
  ].filter(function (it) { return !it[3]; });
  var moreActive = more.some(function (it) { return it[0] === active; });
  var mainHtml = main.map(function (it) {
    return '<a class="subtab' + (it[0] === active ? ' active' : '') + '" href="' + it[2] + '">' + esc(it[1]) + '</a>';
  }).join('');
  var moreHtml = more.map(function (it) {
    return '<a class="more-item' + (it[0] === active ? ' active' : '') + '" href="' + it[2] + '">' + esc(it[1]) + '</a>';
  }).join('');
  el.innerHTML = mainHtml +
    '<div class="more-wrap">' +
      '<button type="button" class="subtab more-btn' + (moreActive ? ' active' : '') +
        '" aria-haspopup="true" aria-expanded="false">More</button>' +
      '<div class="more-menu" hidden>' + moreHtml + '</div>' +
    '</div>';

  // Dropdown open/close (click to toggle, click-away or Escape to close).
  var wrap = el.querySelector('.more-wrap');
  var btn = wrap.querySelector('.more-btn');
  var menu = wrap.querySelector('.more-menu');
  function onDoc(e) { if (!wrap.contains(e.target)) close(); }
  function onKey(e) { if (e.key === 'Escape') close(); }
  function close() {
    menu.hidden = true; btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDoc, true);
    document.removeEventListener('keydown', onKey, true);
  }
  function open() {
    menu.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', onDoc, true);
    document.addEventListener('keydown', onKey, true);
  }
  btn.addEventListener('click', function (e) { e.stopPropagation(); if (menu.hidden) open(); else close(); });
}

/* Operations left sidebar sub-nav. Fills the #operationsNav <aside> on the
   Operations page and its sub-pages (Buyer Analysis, Invoices). `active` is the
   current page's key. Single source of truth for the sub-nav list. */
function renderOperationsSidebar(active) {
  var el = document.getElementById('operationsNav');
  if (!el) return;
  var items = [
    ['overview', 'Overview',       'operations.html'],
    ['buyer',    'Buyer Analysis', 'mag_buyer_sheet.html'],
    ['invoices', 'Invoices',       'invoice_tracking.html'],
  ];
  el.innerHTML = items.map(function (it) {
    var key = it[0], label = it[1], href = it[2];
    var cls = 'subnav-link' + (key === active ? ' active' : '');
    return '<a class="' + cls + '" href="' + href + '">' + label + '</a>';
  }).join('');
}

/* AI & Automation left sidebar sub-nav. Fills the #aiAutomationNav <aside> on the
   AI & Automation pages. `active` is the current page's key. Single source of truth
   for the sub-nav list. (Pages are blank placeholders for now.) */
function renderAiAutomationSidebar(active) {
  var el = document.getElementById('aiAutomationNav');
  if (!el) return;
  var items = [
    ['builds',          'DB Automations',       'builds_monitoring.html'],
    ['claude-routines', 'Claude Code Routines', 'claude_routines.html'],
    ['n8n-automations', 'n8n Automations',      'n8n_automations.html'],
    ['checkin',         'Team Check-in',        'checkin.html'],
    ['ticketing',       'Ticketing',            'ticketing.html'],
  ];
  el.innerHTML = items.map(function (it) {
    var key = it[0], label = it[1], href = it[2];
    var cls = 'subnav-link' + (key === active ? ' active' : '');
    return '<a class="' + cls + '" href="' + href + '">' + label + '</a>';
  }).join('');
}

/* Sales left sidebar sub-nav. Fills the #salesNav <aside> on the Sales page and
   its sub-pages. `active` is the current page's key. Single source of truth for
   the sub-nav list.
   The links are grouped under "main tabs" (rendered as section headings): the
   existing lead queues sit under "Outbound"; the Leader X campaign tooling sits
   under "Leader X". Each group is [title, items] where items are [key,label,href]. */
function renderSalesSidebar(active) {
  var el = document.getElementById('salesNav');
  if (!el) return;
  var groups = [
    ['Outbound', [
      ['alternate',   'Alternate Leads', 'alternate_leads.html'],
      ['insta-leads', 'Instagram Leads', 'insta_leads.html'],
      ['educ-leads',  'Education Leads', 'education_leads.html'],
    ]],
    ['Leader X', [
      ['batch-email-drafter', 'Batch Email Drafter', 'batch_email_drafter.html'],
    ]],
  ];
  el.innerHTML = groups.map(function (g) {
    var links = g[1].map(function (it) {
      var cls = 'subnav-link' + (it[0] === active ? ' active' : '');
      return '<a class="' + cls + '" href="' + it[2] + '">' + esc(it[1]) + '</a>';
    }).join('');
    return '<div class="subnav-group">' + esc(g[0]) + '</div>' + links;
  }).join('');
}

/* ---------- Shared Custom Date Range control ---------- */
/* Mirrors the Lead Tracker (ac_contact_sources.html) From/To + quick-range popover,
   but packaged as a shared helper so the 8 Marketing sub-tabs don't hand-duplicate it.
   renderDateRange() injects the trigger + popover right AFTER the #fySeg toggle so it
   sits beside the FY filter. wireDateRange({onChange}) wires open/close + the inputs and
   calls onChange(range) on every change. getDateRange() -> {from,to} ('' when unset);
   dateRangeActive() -> bool; dateRangeQS() -> '?from=..&to=..' (or ''). While a range is
   set the #fySeg toggle is dimmed (range takes precedence). Quick ranges: 30d/90d/12m/All. */
function renderDateRange(opts) {
  opts = opts || {};
  var seg = document.getElementById(opts.after || 'fySeg');
  if (!seg || document.getElementById('drWrap')) return;
  var wrap = document.createElement('div');
  wrap.className = 'dr-daterange';
  wrap.id = 'drWrap';
  wrap.innerHTML =
    '<span class="ctl-label">Custom date range</span>' +
    '<button type="button" class="dr-btn" id="drBtn" aria-haspopup="true" aria-expanded="false">Set range</button>' +
    '<div class="dr-popup" id="drPopup" hidden>' +
      '<div class="dr-field"><label for="drFrom">From</label><input type="date" id="drFrom" /></div>' +
      '<div class="dr-field"><label for="drTo">To</label><input type="date" id="drTo" /></div>' +
      '<div class="dr-quick" id="drQuick">' +
        '<button type="button" data-days="30">30d</button>' +
        '<button type="button" data-days="90">90d</button>' +
        '<button type="button" data-days="365">12m</button>' +
        '<button type="button" data-days="0" class="active">All</button>' +
      '</div>' +
      '<button type="button" class="dr-reset" id="drReset">Reset</button>' +
    '</div>';
  seg.parentNode.insertBefore(wrap, seg.nextSibling);   // right beside the FY toggle
}

function getDateRange() {
  var f = document.getElementById('drFrom'), t = document.getElementById('drTo');
  return { from: (f && f.value) || '', to: (t && t.value) || '' };
}
function dateRangeActive() {
  var r = getDateRange();
  return !!(r.from || r.to);
}
function dateRangeQS() {
  var r = getDateRange(), q = [];
  if (r.from) q.push('from=' + encodeURIComponent(r.from));
  if (r.to) q.push('to=' + encodeURIComponent(r.to));
  return q.length ? ('?' + q.join('&')) : '';
}
function setFySegDisabled(disabled) {
  var seg = document.getElementById('fySeg');
  if (!seg) return;
  seg.classList.toggle('seg-disabled', !!disabled);
  seg.setAttribute('aria-disabled', String(!!disabled));
}

function wireDateRange(cfg) {
  cfg = cfg || {};
  var onChange = cfg.onChange || function () {};
  var btn = document.getElementById('drBtn');
  var popup = document.getElementById('drPopup');
  var fromEl = document.getElementById('drFrom');
  var toEl = document.getElementById('drTo');
  if (!btn || !popup) return;

  function fmtShort(iso) {               // 'YYYY-MM-DD' -> 'D Mon YYYY'
    if (!iso) return '';
    var p = String(iso).split('-'); if (p.length !== 3) return iso;
    var mon = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][(+p[1]) - 1] || p[1];
    return (+p[2]) + ' ' + mon + ' ' + p[0];
  }
  function clearQuick() {
    popup.querySelectorAll('#drQuick button').forEach(function (b) { b.classList.remove('active'); });
  }
  function updateLabel() {
    var r = getDateRange();
    var quick = popup.querySelector('#drQuick button.active');
    var days = quick ? quick.getAttribute('data-days') : null;
    var label, active = true;
    if (days && days !== '0') label = 'Last ' + quick.textContent;
    else if (r.from && r.to) label = fmtShort(r.from) + ' – ' + fmtShort(r.to);
    else if (r.from) label = 'From ' + fmtShort(r.from);
    else if (r.to) label = 'Until ' + fmtShort(r.to);
    else { label = 'Set range'; active = false; }
    btn.textContent = label;
    btn.classList.toggle('active', active);
    setFySegDisabled(active);
  }
  function fire() { updateLabel(); onChange(getDateRange()); }
  function setQuick(days) {
    if (!days) { fromEl.value = ''; toEl.value = ''; }
    else {
      var end = new Date();
      var start = new Date(); start.setDate(start.getDate() - days);
      toEl.value = end.toISOString().slice(0, 10);
      fromEl.value = start.toISOString().slice(0, 10);
    }
    fire();
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    var willOpen = popup.hidden;
    popup.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
  });
  popup.addEventListener('click', function (e) { e.stopPropagation(); });
  document.addEventListener('click', function (e) {
    if (!popup.hidden && e.target !== btn) { popup.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !popup.hidden) { popup.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
  });
  fromEl.addEventListener('change', function () { clearQuick(); fire(); });
  toEl.addEventListener('change', function () { clearQuick(); fire(); });
  popup.querySelectorAll('#drQuick button').forEach(function (b) {
    b.addEventListener('click', function () {
      clearQuick(); b.classList.add('active');
      setQuick(Number(b.getAttribute('data-days')));
    });
  });
  document.getElementById('drReset').addEventListener('click', function () {
    clearQuick();
    popup.querySelector('#drQuick button[data-days="0"]').classList.add('active');
    fromEl.value = ''; toEl.value = '';
    fire();
  });
  updateLabel();
}

/* Sortable + searchable table. Builds its own search box and re-renders on
   header click / typing. columns: [{key,label,unit,render}] (same shape as
   renderTable; `unit:'date'` sorts chronologically). opts:
   { search, searchPlaceholder, emptyText, sortKey, sortDir, onCount }.
   Cell text is escaped unless a column supplies its own `render` (which is
   responsible for escaping its output). */
function renderSortableTable(containerId, rows, columns, opts) {
  opts = opts || {};
  var host = document.getElementById(containerId);
  if (!host) return;
  // state.filters maps a column key -> Set of allowed plain-text values
  // (textOf projection). A column absent from the map is unfiltered.
  // When opts.stateStore is supplied, the caller owns the state object so that
  // column filters / search / sort survive a re-render (e.g. a show/hide-column
  // toggle that rebuilds the table over the same data). Defaults fill any gaps.
  var state = opts.stateStore || {};
  if (!state.filters) state.filters = {};
  if (!('key' in state)) state.key = opts.sortKey || null;
  if (!('dir' in state)) state.dir = opts.sortDir || 'asc';
  if (!('q' in state)) state.q = '';
  if (!('page' in state)) state.page = 1;
  var filterable = opts.columnFilters !== false;
  var pageSize = opts.pageSize || null;
  var openPanel = null; // currently-open column-filter panel (mounted on <body>)

  function isNum(c) { return c && c.unit && c.unit !== 'text' && c.unit !== 'date'; }
  // Plain-text projection of a cell, used for search + text sorting.
  function textOf(row, c) {
    var v = row[c.key];
    // A column may supply `text(v,row)` for a stable filter/sort/search projection,
    // used instead of stripping tags from `render` — needed when the rendered cell is
    // an interactive control (e.g. a <select>) whose HTML doesn't reflect the value.
    if (c.text) { var tv = c.text(v, row); return tv == null ? '' : String(tv); }
    if (c.render) return String(c.render(v, row) == null ? '' : c.render(v, row)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (v == null) return '';
    if (isNum(c)) return String(fmt(v, c.unit));
    if (c.unit === 'date') return fmtDate(v);
    return String(v);
  }

  function view() {
    var list = rows.slice();
    if (state.q) {
      var q = state.q.toLowerCase();
      list = list.filter(function (row) {
        return columns.some(function (c) { return textOf(row, c).toLowerCase().indexOf(q) !== -1; });
      });
    }
    var fkeys = Object.keys(state.filters);
    if (fkeys.length) {
      list = list.filter(function (row) {
        return fkeys.every(function (k) {
          var set = state.filters[k];
          var col = columns.filter(function (c) { return c.key === k; })[0];
          return !col || set.has(textOf(row, col));
        });
      });
    }
    if (state.key) {
      var col = columns.filter(function (c) { return c.key === state.key; })[0];
      list.sort(function (a, b) {
        var av, bv;
        if (isNum(col)) { av = Number(a[col.key]); bv = Number(b[col.key]); if (isNaN(av)) av = -Infinity; if (isNaN(bv)) bv = -Infinity; }
        else if (col.unit === 'date') { av = new Date(a[col.key] || 0).getTime() || 0; bv = new Date(b[col.key] || 0).getTime() || 0; }
        else { av = textOf(a, col).toLowerCase(); bv = textOf(b, col).toLowerCase(); }
        if (av < bv) return state.dir === 'asc' ? -1 : 1;
        if (av > bv) return state.dir === 'asc' ? 1 : -1;
        return 0;
      });
    }
    return list;
  }

  function draw() {
    var list = view();
    var totalPages = pageSize ? (Math.ceil(list.length / pageSize) || 1) : 1;
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;

    var startIdx = pageSize ? (state.page - 1) * pageSize : 0;
    var displayList = pageSize ? list.slice(startIdx, startIdx + pageSize) : list;

    // Columns flagged { hidden: true } are not rendered (header or cells), but
    // stay in `columns` so sorting/filtering/search by their key still works
    // (e.g. a default sort on a column that is toggled off).
    var visibleColumns = columns.filter(function (c) { return !c.hidden; });

    var thead = '<tr>' + visibleColumns.map(function (c) {
      var active = state.key === c.key;
      var caret = active ? (state.dir === 'asc' ? ' ▲' : ' ▼') : '';
      var funnel = filterable
        ? '<button type="button" class="th-filter-btn' + (state.filters[c.key] ? ' active' : '') +
          '" data-fkey="' + esc(c.key) + '" aria-label="Filter ' + esc(c.label) + '" title="Filter">▾</button>'
        : '';
      return '<th class="sortable ' + (isNum(c) ? 'num ' : '') + (active ? 'active' : '') +
        '" data-key="' + esc(c.key) + '"><span class="th-label">' + esc(c.label) + caret + '</span>' + funnel + '</th>';
    }).join('') + '</tr>';
    var tbody = displayList.length ? displayList.map(function (row) {
      var rowCls = opts.rowClass ? String(opts.rowClass(row) || '') : '';
      return '<tr' + (rowCls ? ' class="' + esc(rowCls) + '"' : '') + '>' + visibleColumns.map(function (c) {
        var v = row[c.key];
        var cell = c.render ? c.render(v, row) : (v == null ? '—' : (isNum(c) ? fmt(v, c.unit) : (c.unit === 'date' ? esc(fmtDate(v)) : esc(v))));
        return '<td class="' + (isNum(c) ? 'num' : '') + '">' + cell + '</td>';
      }).join('') + '</tr>';
    }).join('') : '<tr><td class="muted" colspan="' + visibleColumns.length + '">' + esc(opts.emptyText || 'No rows.') + '</td></tr>';

    box.innerHTML = '<table class="data sortable-table"><thead>' + thead + '</thead><tbody>' + tbody + '</tbody></table>';
    box.querySelectorAll('th.sortable').forEach(function (th) {
      th.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('.th-filter-btn')) return; // filter button handles itself
        var k = th.getAttribute('data-key');
        if (state.key === k) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
        else { state.key = k; state.dir = 'asc'; }
        state.page = 1;
        draw();
      });
    });
    if (filterable) {
      box.querySelectorAll('.th-filter-btn').forEach(function (btn) {
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          var k = btn.getAttribute('data-fkey');
          var col = columns.filter(function (c) { return c.key === k; })[0];
          if (col) toggleFilter(btn.closest('th'), col);
        });
      });
    }

    if (pageSize) {
      var rangeText = list.length ? (startIdx + 1) + '–' + Math.min(startIdx + pageSize, list.length) + ' of ' + list.length : '0';
      pagBox.innerHTML = '<div class="table-pagination" style="display:flex;align-items:center;justify-content:space-between;margin-top:12px;padding:4px 0;">' +
        '<button type="button" class="acs-reset pg-prev"' + (state.page <= 1 ? ' disabled style="opacity:0.4;cursor:default"' : '') + '>← Previous</button>' +
        '<span class="muted" style="font-size:13px">Page ' + state.page + ' of ' + totalPages + ' (' + rangeText + ' rows)</span>' +
        '<button type="button" class="acs-reset pg-next"' + (state.page >= totalPages ? ' disabled style="opacity:0.4;cursor:default"' : '') + '>Next →</button>' +
        '</div>';

      var prevBtn = pagBox.querySelector('.pg-prev');
      var nextBtn = pagBox.querySelector('.pg-next');
      if (prevBtn && state.page > 1) {
        prevBtn.addEventListener('click', function () { state.page--; draw(); });
      }
      if (nextBtn && state.page < totalPages) {
        nextBtn.addEventListener('click', function () { state.page++; draw(); });
      }
    }

    if (typeof opts.onCount === 'function') opts.onCount(list.length, rows.length, list);
    if (typeof opts.onFilter === 'function') opts.onFilter(list, rows);
    if (typeof opts.onFiltered === 'function') opts.onFiltered(list, rows);
  }

  // ---- per-column value filters (Google-Sheets style) ----
  function distinctValues(col) {
    var seen = {}, out = [];
    rows.forEach(function (row) {
      var t = textOf(row, col);
      if (!Object.prototype.hasOwnProperty.call(seen, t)) { seen[t] = true; out.push(t); }
    });
    out.sort(function (a, b) {
      if (a === b) return 0;
      if (a === '') return 1;   // blanks last
      if (b === '') return -1;
      var la = a.toLowerCase(), lb = b.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });
    return out;
  }

  function closePanel() {
    if (!openPanel) return;
    openPanel.remove();
    openPanel = null;
    document.removeEventListener('mousedown', onDocDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', closePanel, true);
  }
  function onDocDown(e) {
    if (!openPanel) return;
    if (!openPanel.contains(e.target) && !(e.target.closest && e.target.closest('.th-filter-btn'))) closePanel();
  }
  function onScroll(e) {
    if (!openPanel) return;
    var t = e.target;
    // The panel is positioned to the document, so it scrolls with the page —
    // a window/page scroll must NOT close it.
    if (t === document || t === window || t === document.documentElement || t === document.body) return;
    // Scrolling the panel's own value list (mouse wheel or the scrollbar
    // up/down buttons) fires a captured scroll event too — don't treat that
    // as a scroll-away, or the panel closes the moment you scroll it.
    if (t && t.nodeType === 1 && openPanel.contains(t)) return;
    // A real scroll-away (e.g. the horizontally-scrolling table container
    // moving the header cell out from under the panel) — close it.
    closePanel();
  }
  function onKeyDown(e) { if (e.key === 'Escape') closePanel(); }

  function toggleFilter(th, col) {
    var wasThis = openPanel && openPanel.getAttribute('data-key') === col.key;
    closePanel();
    if (wasThis) return;
    openFilterPanel(th, col);
  }

  function openFilterPanel(th, col) {
    var values = distinctValues(col);
    var allowed = state.filters[col.key]; // Set or undefined (= all)

    var panel = document.createElement('div');
    panel.className = 'col-filter-panel';
    panel.setAttribute('data-key', col.key);

    var search = document.createElement('input');
    search.type = 'search'; search.className = 'cf-search'; search.placeholder = 'Filter values…';

    var actions = document.createElement('div'); actions.className = 'cf-actions';
    var selAll = document.createElement('button'); selAll.type = 'button'; selAll.className = 'cf-link'; selAll.textContent = 'Select all';
    var clr = document.createElement('button'); clr.type = 'button'; clr.className = 'cf-link'; clr.textContent = 'Clear';
    actions.appendChild(selAll); actions.appendChild(clr);

    var listEl = document.createElement('div'); listEl.className = 'cf-list';

    function isChecked(v) { return !allowed || allowed.has(v); }
    function ensureSet() { if (!allowed) allowed = new Set(values); return allowed; }
    function apply() {
      if (allowed && allowed.size === values.length) { delete state.filters[col.key]; allowed = undefined; }
      else if (allowed) { state.filters[col.key] = allowed; }
      draw();
    }
    function renderList() {
      var q = search.value.trim().toLowerCase();
      listEl.innerHTML = '';
      values.forEach(function (v) {
        var label = v === '' ? '(Blanks)' : v;
        if (q && label.toLowerCase().indexOf(q) === -1) return;
        var item = document.createElement('label'); item.className = 'cf-item';
        var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = isChecked(v);
        cb.addEventListener('change', function () {
          var set = ensureSet();
          if (cb.checked) set.add(v); else set.delete(v);
          apply();
        });
        var span = document.createElement('span'); span.textContent = label;
        item.appendChild(cb); item.appendChild(span);
        listEl.appendChild(item);
      });
    }
    search.addEventListener('input', renderList);
    selAll.addEventListener('click', function () { allowed = new Set(values); apply(); renderList(); });
    clr.addEventListener('click', function () { allowed = new Set(); apply(); renderList(); });

    panel.appendChild(search); panel.appendChild(actions); panel.appendChild(listEl);
    document.body.appendChild(panel);
    renderList();

    var r = th.getBoundingClientRect();
    panel.style.top = (r.bottom + window.scrollY + 2) + 'px';
    var left = r.left + window.scrollX;
    var maxLeft = window.scrollX + document.documentElement.clientWidth - panel.offsetWidth - 8;
    if (left > maxLeft) left = Math.max(window.scrollX + 8, maxLeft);
    panel.style.left = left + 'px';

    openPanel = panel;
    setTimeout(function () {
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', closePanel, true);
    }, 0);
    search.focus();
  }

  host.innerHTML = '';
  if (opts.search !== false) {
    var input = document.createElement('input');
    input.type = 'search';
    input.className = 'table-search';
    input.placeholder = opts.searchPlaceholder || 'Search…';
    input.value = state.q || ''; // restore persisted search text across re-renders
    input.addEventListener('input', function () { state.q = input.value.trim(); state.page = 1; draw(); });
    host.appendChild(input);
  }
  var box = document.createElement('div');
  box.className = 'table-scroll';
  host.appendChild(box);
  var pagBox = document.createElement('div');
  if (pageSize) host.appendChild(pagBox);
  draw();
}

/* ---------- Chart.js helpers ---------- */
var _charts = {}; // canvasId -> Chart instance (so we can destroy/recreate)

function _baseOptions(tc) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { labels: { color: tc.text, usePointStyle: true, boxWidth: 8 } },
      tooltip: { backgroundColor: tc.surface, titleColor: tc.text, bodyColor: tc.text, borderColor: tc.border, borderWidth: 1 },
    },
    scales: {
      x: { ticks: { color: tc.muted }, grid: { color: tc.grid } },
      y: { ticks: { color: tc.muted }, grid: { color: tc.grid } },
    },
  };
}

/* Line chart. series: [{key,label,color}]. Legend click hides a line.
   opts: { xKey (default 'date'), xLabel (fn, default shortDate) } */
function lineChart(canvasId, data, series, opts) {
  opts = opts || {};
  var xKey = opts.xKey || 'date';
  var xLabel = opts.xLabel || shortDate;
  var tc = themeColors();
  var cfg = {
    type: 'line',
    data: {
      labels: data.map(function (d) { return xLabel(d[xKey]); }),
      datasets: series.map(function (s) {
        return {
          label: s.label, data: data.map(function (d) { return d[s.key]; }),
          borderColor: s.color, backgroundColor: s.color, tension: 0.3,
          pointRadius: 0, pointHoverRadius: 4, borderWidth: 2,
        };
      }),
    },
    options: _baseOptions(tc),
  };
  _make(canvasId, cfg);
}

/* Bar chart. horizontal=true for a category-on-y layout. */
function barChart(canvasId, labels, values, opts2) {
  opts2 = opts2 || {};
  var tc = themeColors();
  var base = _baseOptions(tc);
  base.plugins.legend.display = false;
  if (opts2.horizontal) base.indexAxis = 'y';
  _make(canvasId, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        data: values,
        backgroundColor: opts2.colors || tc.accent,
        borderRadius: 6, maxBarThickness: 46,
      }],
    },
    options: base,
  });
}

/* Doughnut/pie chart. items: [{label,value}] */
function pieChart(canvasId, items) {
  var tc = themeColors();
  _make(canvasId, {
    type: 'doughnut',
    data: {
      labels: items.map(function (i) { return i.label; }),
      datasets: [{ data: items.map(function (i) { return i.value; }),
        backgroundColor: PALETTE, borderColor: tc.surface, borderWidth: 2 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '58%',
      plugins: { legend: { position: 'bottom', labels: { color: tc.text, usePointStyle: true, boxWidth: 8, padding: 12 } } },
    },
  });
}

function _make(canvasId, cfg) {
  if (_charts[canvasId]) _charts[canvasId].destroy();
  var el = document.getElementById(canvasId);
  if (!el) return;
  _charts[canvasId] = new Chart(el.getContext('2d'), cfg);
}

/* ---------- Chart / table view toggle for the main trend ----------
   Expects, in the HTML: a .segmented with data-view buttons ("chart"/"table"),
   an element #<baseId>-chart (the chart-box) and #<baseId>-table (table box). */
function wireViewToggle(baseId, buildTable) {
  var seg = document.querySelector('[data-view-for="' + baseId + '"]');
  if (!seg) return;
  seg.querySelectorAll('button').forEach(function (b) {
    b.addEventListener('click', function () {
      seg.querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
      b.classList.add('active');
      var view = b.getAttribute('data-view');
      document.getElementById(baseId + '-chart').hidden = view !== 'chart';
      var tableBox = document.getElementById(baseId + '-table');
      tableBox.hidden = view !== 'table';
      if (view === 'table') buildTable();
    });
  });
}

/* ---------- Page bootstrap ---------- */
/* Call initPage('sales', renderFn). renderFn(data) is called on load, on range
   change, and on theme toggle (with cached data for theme). */
function initPage(area, renderFn) {
  if (!requireLogin()) return;

  // Restricted (partner) users may only view the Leads & Bookings page — send
  // them there from anywhere else, and hide all cross-page navigation here.
  // This site hosts sales lead queues only; restricted (partner) accounts have no
  // page here and are blocked by the server, so sign them out at the door.
  if (isRestrictedUser()) {
    logout();
    return;
  }

  // top bar
  var u = currentUser();
  var nameEl = document.getElementById('userName');
  if (nameEl) nameEl.textContent = u ? (u.name || u.email) : '';
  var logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.addEventListener('click', logout);
  var themeBtn = document.getElementById('themeBtn');
  if (themeBtn) {
    var syncLabel = function () { themeBtn.textContent = currentTheme() === 'dark' ? '☀ Light' : '☾ Dark'; };
    syncLabel();
    themeBtn.addEventListener('click', function () { toggleTheme(); syncLabel(); });
  }

  var cache = null;

  // date range toggle
  var rangeSeg = document.getElementById('rangeToggle');
  if (rangeSeg) {
    var r = getRange();
    rangeSeg.querySelectorAll('button').forEach(function (b) {
      if (b.getAttribute('data-range') === r) b.classList.add('active');
      b.addEventListener('click', function () {
        rangeSeg.querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        setRange(b.getAttribute('data-range'));
        load();
      });
    });
  }

  // re-render charts (with cached data) when the theme changes
  window.onThemeChange = function () { if (cache) renderFn(cache); };

  function load() {
    fetchMetrics(area, getRange())
      .then(function (data) { cache = data; renderFn(data); })
      .catch(function (err) { console.error(err); });
  }
  // Pages that render their own data (no metrics payload) call initPage with no
  // renderFn — skip the /api/metrics/:area fetch for them.
  if (renderFn) load();
}
