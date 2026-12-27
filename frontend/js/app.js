/* =====================================================================
   Global Opportunities — app.js
   Communicates with the FastAPI backend at API_BASE.
   Change API_BASE if you deploy the backend to a different host/port.
   ===================================================================== */

const API_BASE = (() => {
  if (window.OPPORTUNITYFINDER_API_BASE) {
    return window.OPPORTUNITYFINDER_API_BASE;
  }

  if (window.location && window.location.origin && window.location.origin !== 'null') {
    return `${window.location.origin}/api/v1`;
  }

  return 'http://127.0.0.1:8000/api/v1';
})();

/* ---------- shared state ---------- */
const state = {
  page: 1,
  perPage: 12,
  type: '',
  field: '',
  location: '',
  search: '',
  sort: 'newest',
  totalPages: 1,
};

/* ---------- DOM shortcuts ---------- */
const $ = id => document.getElementById(id);
const grid        = $('grid');
const loading     = $('loading');
const loadingMsg  = $('loadingMsg');
const emptyState  = $('emptyState');
const listingsError = $('listingsError');
const listingsErrorMessage = $('listingsErrorMessage');
const results     = $('results');
const pagination  = $('pagination');
const resultsMeta = $('resultsMeta');
const searchInput = $('searchInput');
const scrapeBtn   = $('scrapeBtn');
const modal       = $('modal');
const saveModal   = $('saveModal');

/* opportunity id currently targeted by the save modal */
let _pendingSaveId = null;
let listingsRequest = null;

/* ==========================================================================
   Analytics — self-hosted, no third-party tracker, no cookies.
   A random id lives in localStorage purely to tell "a repeat browser"
   from "a new one" apart in aggregate counts; it never identifies a
   person and nothing here is sold or shared. See app/services/analytics.py.
   ========================================================================== */
function getClientId() {
  const KEY = 'of_client_id';
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
    localStorage.setItem(KEY, id);
  }
  return id;
}

function trackEvent(eventType, value, opportunityId) {
  try {
    const payload = { event_type: eventType, client_id: getClientId() };
    if (value !== undefined && value !== null && value !== '') payload.value = String(value).slice(0, 200);
    if (opportunityId !== undefined) payload.opportunity_id = opportunityId;
    const body = JSON.stringify(payload);
    if (navigator.sendBeacon) {
      navigator.sendBeacon(`${API_BASE}/analytics/event`, new Blob([body], { type: 'application/json' }));
    } else {
      fetch(`${API_BASE}/analytics/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
  } catch (_) { /* analytics must never break the real UX */ }
}

/* ==========================================================================
   Boot
   ========================================================================== */
document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  restoreStateFromUrl();
  fetchStats();
  fetchOpportunities();
  trackEvent('pageview', window.location.pathname);
});

/* ==========================================================================
   Event wiring
   ========================================================================== */
function bindEvents() {
  /* Search */
  $('searchBtn').addEventListener('click', doSearch);
  searchInput.addEventListener('keydown', onSearchInputKeydown);
  searchInput.addEventListener('input', onSearchInputChange);
  document.addEventListener('click', e => {
    if (!e.target.closest('.header-search')) hideSuggestions();
  });

  /* Copy the community-submission email */
  const copyEmailBtn = $('copyEmailBtn');
  if (copyEmailBtn) copyEmailBtn.addEventListener('click', onCopyEmail);

  /* Top nav pills */
  document.querySelectorAll('.nav-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      state.type = btn.dataset.type;
      state.page = 1;
      if (state.type) trackEvent('filter_type', state.type);
      syncNavPills(state.type);
      syncTypePills(state.type);
      syncClearFilters();
      fetchOpportunities({ history: 'push' });
    });
  });

  /* Filter type pills */
  document.querySelectorAll('.pill[data-filter="type"]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.pill[data-filter="type"]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.type = btn.dataset.value;
      state.page = 1;
      if (state.type) trackEvent('filter_type', state.type);
      syncNavPills(state.type);
      syncClearFilters();
      fetchOpportunities({ history: 'push' });
    });
  });

  /* Dropdowns */
  $('fieldFilter').addEventListener('change', e => {
    state.field = e.target.value;
    state.page = 1;
    if (state.field) trackEvent('filter_field', state.field);
    syncClearFilters();
    fetchOpportunities({ history: 'push' });
  });

  $('locationFilter').addEventListener('change', e => {
    state.location = e.target.value;
    state.page = 1;
    if (state.location) trackEvent('filter_location', state.location);
    syncClearFilters();
    fetchOpportunities({ history: 'push' });
  });

  /* Sort */
  $('sortSelect').addEventListener('change', e => {
    state.sort = e.target.value;
    state.page = 1;
    trackEvent('sort', state.sort);
    fetchOpportunities({ history: 'push' });
  });

  /* Scrape triggers */
  scrapeBtn.addEventListener('click', triggerScrape);
  $('emptyBtn').addEventListener('click', triggerScrape);
  $('retryListings').addEventListener('click', () => {
    fetchStats();
    fetchOpportunities();
  });
  $('clearFilters').addEventListener('click', clearFilters);
  $('closeModal').addEventListener('click', () => { modal.style.display = 'none'; });

  /* Save-opportunity modal, and apply-click tracking */
  grid.addEventListener('click', e => {
    const saveBtn = e.target.closest('.btn-save');
    if (saveBtn) {
      _pendingSaveId = Number(saveBtn.dataset.id);
      trackEvent('save_click', null, _pendingSaveId);
      saveModal.style.display = 'flex';
      return;
    }
    const applyLink = e.target.closest('.btn-apply');
    if (applyLink) {
      trackEvent('apply_click', null, Number(applyLink.dataset.id));
    }
  });
  $('closeSaveModal').addEventListener('click', () => { saveModal.style.display = 'none'; });
  $('saveForm').addEventListener('submit', onSaveSubmit);

  /* Pagination — delegated, since script-src has no 'unsafe-inline' and
     the buttons are re-rendered on every page change (see pgBtn/goPage). */
  pagination.addEventListener('click', e => {
    const btn = e.target.closest('.page-btn');
    if (!btn || btn.disabled) return;
    const p = parseInt(btn.dataset.page, 10);
    if (p) goPage(p);
  });

  window.addEventListener('popstate', () => {
    restoreStateFromUrl();
    fetchOpportunities();
  });
}

function doSearch() {
  hideSuggestions();
  state.search = searchInput.value.trim();
  state.page   = 1;
  if (state.search) trackEvent('search', state.search);
  syncClearFilters();
  fetchOpportunities({ history: 'push' });
}

function clearFilters() {
  state.type = '';
  state.field = '';
  state.location = '';
  state.search = '';
  state.page = 1;
  searchInput.value = '';
  $('fieldFilter').value = '';
  $('locationFilter').value = '';
  syncNavPills('');
  syncTypePills('');
  syncClearFilters();
  return fetchOpportunities({ history: 'push' });
}

function syncClearFilters() {
  $('clearFilters').hidden = !(state.type || state.field || state.location || state.search);
}

function restoreStateFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const validTypes = new Set([...document.querySelectorAll('.nav-pill')].map(button => button.dataset.type));
  const validField = [...$('fieldFilter').options].some(option => option.value === params.get('field'));
  const validLocation = [...$('locationFilter').options].some(option => option.value === params.get('location'));
  const page = params.get('page');
  const parsedPage = page && /^\d+$/.test(page) ? Number(page) : 1;

  state.type = validTypes.has(params.get('type')) ? params.get('type') : '';
  state.field = validField ? params.get('field') : '';
  state.location = validLocation ? params.get('location') : '';
  state.search = (params.get('search') || '').trim().slice(0, 200);
  state.sort = ['newest', 'closing'].includes(params.get('sort')) ? params.get('sort') : 'newest';
  state.page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  searchInput.value = state.search;
  $('fieldFilter').value = state.field;
  $('locationFilter').value = state.location;
  $('sortSelect').value = state.sort;
  syncNavPills(state.type);
  syncTypePills(state.type);
  syncClearFilters();
  syncUrlState('replace');
}

function syncUrlState(method = 'push') {
  const url = new URL(window.location.href);
  ['type', 'field', 'location', 'search', 'sort', 'page'].forEach(key => url.searchParams.delete(key));
  if (state.type) url.searchParams.set('type', state.type);
  if (state.field) url.searchParams.set('field', state.field);
  if (state.location) url.searchParams.set('location', state.location);
  if (state.search) url.searchParams.set('search', state.search);
  if (state.sort !== 'newest') url.searchParams.set('sort', state.sort);
  if (state.page > 1) url.searchParams.set('page', state.page);

  const nextUrl = `${url.pathname}${url.search}${url.hash}`;
  if (nextUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history[`${method}State`]({}, '', nextUrl);
  }
}

/* ==========================================================================
   Header search — autocomplete suggestions
   ========================================================================== */
const suggestionsList = $('searchSuggestions');
let _suggestTimer = null;
let _suggestActiveIndex = -1;
let _suggestItems = [];
let _suggestRequestId = 0;

function onSearchInputKeydown(e) {
  const open = _suggestItems.length > 0 && !suggestionsList.hidden;
  if (e.key === 'Enter') {
    if (open && _suggestActiveIndex >= 0) {
      e.preventDefault();
      chooseSuggestion(_suggestItems[_suggestActiveIndex]);
    } else {
      doSearch();
    }
    return;
  }
  if (!open) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    setActiveSuggestion((_suggestActiveIndex + 1) % _suggestItems.length);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    setActiveSuggestion((_suggestActiveIndex - 1 + _suggestItems.length) % _suggestItems.length);
  } else if (e.key === 'Escape') {
    hideSuggestions();
  }
}

function onSearchInputChange() {
  const q = searchInput.value.trim();
  hideSuggestions();
  if (q.length < 2) {
    return;
  }
  const requestId = _suggestRequestId;
  _suggestTimer = setTimeout(() => fetchSuggestions(q, requestId), 200);
}

function fetchSuggestions(q, requestId = ++_suggestRequestId) {
  return fetch(`${API_BASE}/opportunities/suggest?q=${encodeURIComponent(q)}`)
    .then(r => (r.ok ? r.json() : { suggestions: [] }))
    .then(data => {
      if (requestId !== _suggestRequestId || searchInput.value.trim() !== q) return;
      renderSuggestions(data.suggestions || []);
    })
    .catch(() => {
      if (requestId === _suggestRequestId) hideSuggestions();
    });
}

function renderSuggestions(items) {
  _suggestItems = items;
  _suggestActiveIndex = -1;
  if (!items.length) {
    hideSuggestions();
    return;
  }
  suggestionsList.innerHTML = items
    .map((text, i) => `<li id="searchSuggestion-${i}" class="search-suggestion" role="option" aria-selected="false" data-index="${i}">${escapeHtml(text)}</li>`)
    .join('');
  suggestionsList.hidden = false;
  searchInput.setAttribute('aria-expanded', 'true');
  suggestionsList.querySelectorAll('.search-suggestion').forEach(el => {
    el.addEventListener('mousedown', e => {
      e.preventDefault();
      chooseSuggestion(items[Number(el.dataset.index)]);
    });
  });
}

function setActiveSuggestion(index) {
  _suggestActiveIndex = index;
  suggestionsList.querySelectorAll('.search-suggestion').forEach((el, i) => {
    el.classList.toggle('is-active', i === index);
    el.setAttribute('aria-selected', String(i === index));
  });
  if (index >= 0) searchInput.setAttribute('aria-activedescendant', `searchSuggestion-${index}`);
  else searchInput.removeAttribute('aria-activedescendant');
}

function chooseSuggestion(text) {
  searchInput.value = text;
  doSearch();
}

function hideSuggestions() {
  clearTimeout(_suggestTimer);
  _suggestRequestId += 1;
  suggestionsList.hidden = true;
  suggestionsList.innerHTML = '';
  _suggestItems = [];
  _suggestActiveIndex = -1;
  searchInput.setAttribute('aria-expanded', 'false');
  searchInput.removeAttribute('aria-activedescendant');
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

/* ==========================================================================
   Footer — copy community-submission email
   ========================================================================== */
function onCopyEmail(e) {
  const btn = e.currentTarget;
  const email = btn.dataset.email;
  const label = btn.querySelector('.copy-btn-label');
  const reset = () => { btn.classList.remove('is-copied'); if (label) label.textContent = 'Copy'; };

  const onCopied = () => {
    btn.classList.add('is-copied');
    if (label) label.textContent = 'Copied!';
    setTimeout(reset, 1800);
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(email).then(onCopied).catch(() => {});
  } else {
    const tmp = document.createElement('textarea');
    tmp.value = email;
    tmp.style.position = 'fixed';
    tmp.style.opacity = '0';
    document.body.appendChild(tmp);
    tmp.select();
    try { document.execCommand('copy'); onCopied(); } catch (_) { /* ignore */ }
    document.body.removeChild(tmp);
  }
}

/* Keep top-nav and filter pills in sync */
function syncTypePills(type) {
  document.querySelectorAll('.pill[data-filter="type"]').forEach(b => {
    b.classList.toggle('active', b.dataset.value === type);
    b.setAttribute('aria-pressed', String(b.dataset.value === type));
  });
}
function syncNavPills(type) {
  document.querySelectorAll('.nav-pill').forEach(b => {
    b.classList.toggle('active', b.dataset.type === type);
    b.setAttribute('aria-pressed', String(b.dataset.type === type));
  });
}

/* Poll scraper status until idle, refreshing the grid as results arrive */
let _pollTimer = null;
let _pollActive = false;
let _pollTicks = 0;
let _refreshAfterListings = false;
function pollWhileScraping() {
  if (_pollActive) return;
  _pollActive = true;
  _pollTicks = 0;
  _pollTimer = setTimeout(checkScraperStatus, 5000);
}

async function checkScraperStatus() {
  if (!_pollActive) return;
  _pollTicks += 1;
  let scrapeStatus = null;
  try {
    const res = await fetch(`${API_BASE}/scraper/status`);
    if (res.ok) scrapeStatus = await res.json();
  } catch (_) { /* retry status on the next tick */ }

  if ((scrapeStatus && !scrapeStatus.scraping_in_progress) || _pollTicks >= 36) {
    stopScrapePolling();
    modal.style.display = 'none';
    fetchStats();
    refreshListingsAfterScrape();
    if (_pollTicks >= 36 && scrapeStatus?.scraping_in_progress) {
      toast('Scrape still running in background.', 'warn');
    } else if (scrapeStatus && !scrapeStatus.scraping_in_progress) {
      toast('Scrape finished. Browse the latest results.');
    }
    return;
  }

  if (_pollTicks % 3 === 0) {
    fetchStats();
    if (!listingsRequest) fetchOpportunities();
  }
  _pollTimer = setTimeout(checkScraperStatus, 5000);
}

function stopScrapePolling() {
  _pollActive = false;
  if (_pollTimer) clearTimeout(_pollTimer);
  _pollTimer = null;
}

function refreshListingsAfterScrape() {
  if (listingsRequest) {
    _refreshAfterListings = true;
    return;
  }
  fetchOpportunities();
}

/* ==========================================================================
   API calls
   ========================================================================== */
async function fetchStats() {
  try {
    const res = await fetch(`${API_BASE}/opportunities/stats`);
    if (!res.ok) return;
    const d = await res.json();
    animateCount('stat-total',       d.total);
    animateCount('stat-scholarship',  d.scholarships);
    animateCount('stat-fellowship',   d.fellowships);
    animateCount('stat-grant',        d.grants);
    animateCount('stat-job',          d.jobs);
    renderPageMeta(d);
  } catch (_) { /* backend not yet reachable */ }
}

/* Freshness line under the page title — a live product shows its pulse. */
function renderPageMeta(stats) {
  const el = $('pageMeta');
  if (!el) return;
  let updated = '';
  if (stats.last_scraped) {
    const mins = Math.max(0, Math.round((Date.now() - new Date(stats.last_scraped)) / 60000));
    if (mins < 60)        updated = ` · updated ${mins <= 1 ? 'just now' : mins + ' minutes ago'}`;
    else if (mins < 2880) updated = ` · updated ${Math.round(mins / 60)} hours ago`;
    else                  updated = ` · updated ${Math.round(mins / 1440)} days ago`;
  }
  el.textContent = `${stats.total.toLocaleString()} open opportunities${updated} · expired listings never shown`;
}

async function fetchListings(url, signal) {
  // Render's free tier can need a full minute to wake. Keep the listing
  // request alive through that window instead of failing after 8 seconds.
  const retryDelays = [2000, 4000, 8000, 12000, 16000, 20000];
  const retryStatuses = [502, 503, 504, 520, 521, 522, 523, 524];

  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw signal.reason;

    const response = await fetch(url, { signal }).catch(error => {
      // Browsers reject fetch with TypeError when the network request fails.
      if (!(error instanceof TypeError) || signal.aborted || attempt === retryDelays.length) {
        throw error;
      }
      return null;
    });

    if (response?.ok) return response.json();
    if (response && (!retryStatuses.includes(response.status) || attempt === retryDelays.length)) {
      throw new Error(`Opportunities request failed (HTTP ${response.status})`);
    }
    await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
  }
}

async function fetchOpportunities(options = {}) {
  if (options.history) syncUrlState(options.history);
  listingsRequest?.abort();
  const request = new AbortController();
  listingsRequest = request;
  const timeout = setTimeout(() => request.abort(), 90_000);
  showLoading(true);

  const params = new URLSearchParams({ page: state.page, per_page: state.perPage });
  if (state.type)     params.set('opportunity_type', state.type);
  if (state.field)    params.set('field',    state.field);
  if (state.location) params.set('location', state.location);
  if (state.search)   params.set('search',   state.search);
  if (state.sort && state.sort !== 'newest') params.set('sort', state.sort);

  try {
    const d = await fetchListings(`${API_BASE}/opportunities/?${params}`, request.signal);
    if (listingsRequest !== request) return;
    state.totalPages = Math.max(1, Number(d.total_pages) || 1);
    if (state.page > state.totalPages) {
      state.page = state.totalPages;
      syncUrlState('replace');
      return fetchOpportunities();
    }
    renderCards(d.data);
    renderPagination(d.total);
    updateMeta(d.total);
  } catch (err) {
    if (listingsRequest === request) {
      console.error(err);
      if (listingsErrorMessage) {
        const status = err?.message?.match(/\(HTTP (\d+)\)/)?.[1];
        listingsErrorMessage.textContent = status
          ? `The listings service returned an error (HTTP ${status}). Please try again.`
          : err?.name === 'AbortError'
            ? 'The listings service is taking longer than expected. Please try again.'
            : 'We could not connect to the listings service. Check your connection and try again.';
      }
      listingsError.style.display = 'block';
    }
  } finally {
    clearTimeout(timeout);
    if (listingsRequest === request) {
      listingsRequest = null;
      showLoading(false);
      if (_refreshAfterListings) {
        _refreshAfterListings = false;
        fetchOpportunities();
      }
    }
  }
}

async function triggerScrape() {
  modal.style.display = 'flex';
  scrapeBtn.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/scraper/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        opportunity_types: ['scholarship', 'fellowship', 'grant', 'job'],
        max_results: 50,
      }),
    });

    if (res.ok) {
      toast('Scraping started! Results will appear automatically.');
      pollWhileScraping();
    } else if (res.status === 409) {
      pollWhileScraping();
      toast('Scraping is already running. Please wait.', 'warn');
    } else if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      toast(body.detail || 'Please wait before requesting another scrape.', 'warn');
    } else {
      toast('Could not start scraping. Check the API server.', 'error');
    }
  } catch (_) {
    toast('Cannot connect to the API. Is the backend running?', 'error');
  } finally {
    scrapeBtn.disabled = false;
  }
}

/* ==========================================================================
   Saved opportunities (no-password: email + manage link)
   ========================================================================== */
async function onSaveSubmit(e) {
  e.preventDefault();
  const email = $('saveEmailInput').value.trim();
  if (!email || _pendingSaveId == null) return;

  try {
    const res = await fetch(`${API_BASE}/saved`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, opportunity_id: _pendingSaveId }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      toast(body.message || 'Saved! Check your email for a manage link.');
      saveModal.style.display = 'none';
      $('saveForm').reset();
    } else {
      toast(body.detail || 'Could not save this opportunity.', 'error');
    }
  } catch (_) {
    toast('Cannot connect to the API. Is the backend running?', 'error');
  }
}

/* ==========================================================================
   Rendering
   ========================================================================== */
function renderCards(items) {
  if (!items || items.length === 0) {
    emptyState.style.display = 'block';
    grid.innerHTML = '';
    return;
  }
  emptyState.style.display = 'none';
  grid.innerHTML = items.map(cardHTML).join('');
}

/* Build a deadline badge that tells people the actual urgency instead of
   leaving them to read a date and do the math themselves. */
function deadlineBadge(opp) {
  if (opp.deadline_at) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const due = new Date(opp.deadline_at + 'T00:00:00');
    const daysLeft = Math.round((due - today) / 86400000);

    if (daysLeft < 0)  return { text: 'Deadline passed', cls: 'tag-deadline-passed' };
    if (daysLeft === 0) return { text: 'Deadline is today', cls: 'tag-deadline-urgent' };
    if (daysLeft === 1) return { text: '1 day left', cls: 'tag-deadline-urgent' };
    if (daysLeft <= 7)  return { text: `${daysLeft} days left`, cls: 'tag-deadline-urgent' };
    if (daysLeft <= 30) return { text: `${daysLeft} days left`, cls: 'tag-deadline-soon' };
    return { text: `Deadline ${opp.deadline || due.toLocaleDateString()}`, cls: 'tag-deadline' };
  }
  if (opp.deadline === 'Rolling') return { text: 'Rolling deadline', cls: 'tag-deadline-rolling' };
  if (opp.deadline) return { text: opp.deadline, cls: 'tag-deadline' };
  return { text: 'Check listing for deadline', cls: 'tag-deadline-unknown' };
}

function cardHTML(opp) {
  const type   = opp.opportunity_type || 'other';
  const labels = { scholarship: 'Scholarship', fellowship: 'Fellowship',
                   grant: 'Grant', job: 'Job', other: 'Other' };

  const dl       = deadlineBadge(opp);
  const deadline = `<span class="tag ${dl.cls}">${esc(dl.text)}</span>`;
  /* Prefer our own original synopsis over the raw scraped description,
     so people get a plain-English idea of the opportunity at a glance. */
  const bodyText = opp.summary || opp.description;
  const desc     = bodyText
    ? `<p class="row-desc">${esc(bodyText.slice(0, 240))}</p>` : '';
  const added    = new Date(opp.scraped_at).toLocaleDateString('en-US',
    { month: 'short', day: 'numeric', year: 'numeric' });

  const metaParts = [];
  if (opp.source_name) metaParts.push(`via ${esc(opp.source_name)}`);
  if (opp.field)       metaParts.push(esc(opp.field));
  if (opp.location)    metaParts.push(esc(opp.location));
  metaParts.push(`Added ${added}`);

  /* Defense in depth: never render a non-http(s) URL as a link */
  const safeUrl = /^https?:\/\//i.test(opp.url || '') ? opp.url : '#';

  return `
    <article class="row">
      <div class="row-main">
        <div class="row-top">
          <span class="badge badge-${type}">${labels[type] || type}</span>
          ${deadline}
        </div>
        <h3 class="row-title">${esc(opp.title)}</h3>
        <p class="row-meta">${metaParts.join(' · ')}</p>
        ${desc}
      </div>
      <div class="row-actions">
        <a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" data-id="${opp.id}"
           class="btn-apply apply-${type}">Apply →</a>
        <button class="btn-save" data-id="${opp.id}" title="Save this opportunity">Save</button>
      </div>
    </article>`;
}

function renderPagination(total) {
  if (state.totalPages <= 1) { pagination.innerHTML = ''; return; }

  const MAX_VISIBLE = 7;
  let start = Math.max(1, state.page - Math.floor(MAX_VISIBLE / 2));
  let end   = Math.min(state.totalPages, start + MAX_VISIBLE - 1);
  if (end - start < MAX_VISIBLE - 1) start = Math.max(1, end - MAX_VISIBLE + 1);

  const btns = [];
  btns.push(pgBtn('‹ Prev', state.page - 1, state.page === 1));
  for (let i = start; i <= end; i++) btns.push(pgBtn(i, i, false, i === state.page));
  btns.push(pgBtn('Next ›', state.page + 1, state.page === state.totalPages));

  pagination.innerHTML = btns.join('');
}

function pgBtn(label, targetPage, disabled, active = false) {
  const ariaLabel = typeof label === 'number' ? `Page ${label}` : label.startsWith('‹') ? 'Previous page' : 'Next page';
  return `<button class="page-btn${active ? ' active' : ''}"
    ${disabled ? 'disabled' : ''}
    ${active ? 'aria-current="page"' : ''}
    aria-label="${ariaLabel}" data-page="${targetPage}">${label}</button>`;
}

/* Called from the delegated click listener on `pagination` (bindEvents) */
function goPage(p) {
  state.page = p;
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  fetchOpportunities({ history: 'push' });
}

function updateMeta(total) {
  if (!total) { resultsMeta.textContent = 'No results found'; return; }
  const s = (state.page - 1) * state.perPage + 1;
  const e = Math.min(state.page * state.perPage, total);
  resultsMeta.textContent = `Showing ${s.toLocaleString()}–${e.toLocaleString()} of ${total.toLocaleString()} opportunities`;
}

/* ==========================================================================
   UI helpers
   ========================================================================== */
let loadingMsgTimer = null;

/* The Render free-tier backend spins down after ~15 minutes idle and takes
 * 30-60s to wake on the next request. A bare spinner during that wait reads
 * as "broken", not "slow" — after 5s, explain what's actually happening. */
function showLoading(on) {
  loading.style.display = on ? 'block' : 'none';
  if (results) results.setAttribute('aria-busy', String(on));
  clearTimeout(loadingMsgTimer);
  if (on) {
    emptyState.style.display = 'none';
    listingsError.style.display = 'none';
    grid.innerHTML = '';
    pagination.innerHTML = '';
    resultsMeta.textContent = '';
    if (loadingMsg) loadingMsg.textContent = 'Loading opportunities…';
    loadingMsgTimer = setTimeout(() => {
      if (loadingMsg) {
        loadingMsg.textContent = 'Still loading — the server may be waking up after inactivity (up to a minute on the first visit).';
      }
    }, 5000);
  }
}

function toast(msg, level = 'info') {
  const colours = { info: '#1e293b', warn: '#d97706', error: '#dc2626' };
  const el = document.createElement('div');
  el.className = 'toast';
  el.style.background = colours[level] || colours.info;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3100);
}

function animateCount(id, target) {
  const el = $(id);
  if (!el || isNaN(target)) return;
  /* rAF doesn't fire in hidden/background tabs — set the value directly
     so stats never sit at "—" for someone who opened us in a new tab. */
  if (document.hidden) { el.textContent = target.toLocaleString(); return; }
  const start    = parseInt(el.textContent) || 0;
  const duration = 900;
  const t0       = performance.now();
  const tick = now => {
    const p = Math.min((now - t0) / duration, 1);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(start + (target - start) * eased).toLocaleString();
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/* XSS-safe HTML escaping */
function esc(str) {
  if (!str) return '';
  const d = document.createElement('div');
  d.textContent = String(str);
  return d.innerHTML;
}
