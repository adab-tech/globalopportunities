import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadScript } from './support/loadScript.js';
import { APP_HTML } from './support/fixtures.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

beforeAll(() => {
  document.body.innerHTML = APP_HTML;
  loadScript('js/app.js');
});

describe('esc', () => {
  it('escapes HTML-significant characters', () => {
    expect(esc('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;'
    );
  });

  it('returns an empty string for falsy input', () => {
    expect(esc('')).toBe('');
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
  });
});

describe('analytics', () => {
  it('does not interrupt the page when local storage is unavailable', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('Storage unavailable'); } });
    try {
      expect(() => trackEvent('search', 'scholarship')).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('deadlineBadge', () => {
  const today = new Date();
  const isoInDays = (n) => {
    const d = new Date(today);
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
  };

  it('flags a passed deadline', () => {
    expect(deadlineBadge({ deadline_at: isoInDays(-1) }).cls).toBe('tag-deadline-passed');
  });

  it('flags today as urgent', () => {
    const badge = deadlineBadge({ deadline_at: isoInDays(0) });
    expect(badge.text).toBe('Deadline is today');
    expect(badge.cls).toBe('tag-deadline-urgent');
  });

  it('flags 1 day left as urgent, singular wording', () => {
    expect(deadlineBadge({ deadline_at: isoInDays(1) }).text).toBe('1 day left');
  });

  it('flags within a week as urgent', () => {
    expect(deadlineBadge({ deadline_at: isoInDays(7) }).cls).toBe('tag-deadline-urgent');
  });

  it('flags within a month as soon, not urgent', () => {
    expect(deadlineBadge({ deadline_at: isoInDays(20) }).cls).toBe('tag-deadline-soon');
  });

  it('falls back to a plain date badge beyond a month', () => {
    expect(deadlineBadge({ deadline_at: isoInDays(90) }).cls).toBe('tag-deadline');
  });

  it('handles a rolling deadline with no parsed date', () => {
    expect(deadlineBadge({ deadline: 'Rolling' }).cls).toBe('tag-deadline-rolling');
  });

  it('falls back to "check listing" when nothing is known', () => {
    expect(deadlineBadge({}).text).toBe('Check listing for deadline');
  });
});

describe('cardHTML', () => {
  const baseOpp = {
    id: 42,
    title: 'Test Fellowship',
    opportunity_type: 'fellowship',
    scraped_at: '2026-01-01T00:00:00Z',
    url: 'https://example.org/apply',
  };

  it('never renders a non-http(s) URL as a link target', () => {
    const html = cardHTML({ ...baseOpp, url: 'javascript:alert(1)' });
    expect(html).toContain('href="#"');
    expect(html).not.toContain('javascript:alert');
  });

  it('escapes the title against injection', () => {
    const html = cardHTML({ ...baseOpp, title: '<img src=x onerror=alert(1)>' });
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img');
  });

  it('renders a valid https URL as the real link target', () => {
    const html = cardHTML(baseOpp);
    expect(html).toContain('href="https://example.org/apply"');
  });
});

describe('pgBtn / renderPagination', () => {
  it('marks the current page active and disables the edge buttons appropriately', () => {
    state.page = 1;
    state.totalPages = 3;
    renderPagination(30);
    expect(pagination.innerHTML).toContain('disabled');
    expect(pagination.innerHTML).toMatch(/active[^>]*>1</);
  });

  it('renders nothing for a single page of results', () => {
    state.page = 1;
    state.totalPages = 1;
    renderPagination(5);
    expect(pagination.innerHTML).toBe('');
  });

  it('never emits an inline event-handler attribute (backend CSP has no unsafe-inline/unsafe-hashes; an onclick="..." attribute here is silently inert in every real browser, not just a lint nit - this exact bug shipped once already)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf-8');
    // Matches HTML attribute syntax (on<word>="...") specifically, not JS
    // identifiers like `const onCopied = ...` that happen to start with "on".
    expect(src).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
  });
});

describe('search autocomplete', () => {
  beforeEach(() => {
    hideSuggestions();
    searchInput.value = '';
  });

  it('escapeHtml neutralizes markup in a suggestion', () => {
    expect(escapeHtml('<b>bold</b>')).not.toContain('<b>');
  });

  it('renderSuggestions populates the list and marks it visible', () => {
    renderSuggestions(['Chevening Scholarships', 'DAAD Scholarships']);
    expect(suggestionsList.hidden).toBe(false);
    expect(suggestionsList.querySelectorAll('.search-suggestion').length).toBe(2);
    expect(searchInput.getAttribute('aria-expanded')).toBe('true');
  });

  it('renderSuggestions with no items hides the list instead of showing empty', () => {
    renderSuggestions([]);
    expect(suggestionsList.hidden).toBe(true);
  });

  it('hideSuggestions clears the list and resets aria-expanded', () => {
    renderSuggestions(['Something']);
    hideSuggestions();
    expect(suggestionsList.hidden).toBe(true);
    expect(suggestionsList.innerHTML).toBe('');
    expect(searchInput.getAttribute('aria-expanded')).toBe('false');
  });

  it('setActiveSuggestion highlights exactly one item', () => {
    renderSuggestions(['A', 'B', 'C']);
    setActiveSuggestion(1);
    const items = suggestionsList.querySelectorAll('.search-suggestion');
    expect(items[0].classList.contains('is-active')).toBe(false);
    expect(items[1].classList.contains('is-active')).toBe(true);
    expect(items[2].classList.contains('is-active')).toBe(false);
    expect(items[1].getAttribute('aria-selected')).toBe('true');
    expect(searchInput.getAttribute('aria-activedescendant')).toBe('searchSuggestion-1');
  });

  it('hides old results immediately when the query changes', () => {
    renderSuggestions(['Old query result']);
    searchInput.value = 'new query';
    onSearchInputChange();

    expect(suggestionsList.hidden).toBe(true);
    expect(searchInput.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('does not replace current results with an out-of-order response', async () => {
    let resolveOlder;
    let resolveNewer;
    const olderResponse = new Promise(resolve => { resolveOlder = resolve; });
    const newerResponse = new Promise(resolve => { resolveNewer = resolve; });
    vi.stubGlobal('fetch', vi.fn()
      .mockReturnValueOnce(olderResponse)
      .mockReturnValueOnce(newerResponse));

    try {
      searchInput.value = 'scholar';
      const olderRequest = fetchSuggestions('scholar');
      searchInput.value = 'scholarship';
      const newerRequest = fetchSuggestions('scholarship');

      resolveNewer({ ok: true, json: async () => ({ suggestions: ['New result'] }) });
      await newerRequest;
      resolveOlder({ ok: true, json: async () => ({ suggestions: ['Stale result'] }) });
      await olderRequest;

      expect(suggestionsList.textContent).toContain('New result');
      expect(suggestionsList.textContent).not.toContain('Stale result');
    } finally {
      vi.unstubAllGlobals();
      hideSuggestions();
    }
  });

  it('chooseSuggestion fills the search box and closes the dropdown', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ total_pages: 1, data: [], total: 0 }),
    });
    renderSuggestions(['Chevening Scholarships']);
    chooseSuggestion('Chevening Scholarships');
    expect(searchInput.value).toBe('Chevening Scholarships');
    expect(suggestionsList.hidden).toBe(true);
  });
});

describe('copy-to-clipboard button', () => {
  it('copies the address via the Clipboard API and shows confirmation', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const btn = document.createElement('button');
    btn.dataset.email = 'hello@globalopportunities.app';
    btn.innerHTML = '<span class="copy-btn-label">Copy</span>';

    onCopyEmail({ currentTarget: btn });
    await Promise.resolve();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('hello@globalopportunities.app');
    expect(btn.classList.contains('is-copied')).toBe(true);
    expect(btn.querySelector('.copy-btn-label').textContent).toBe('Copied!');
  });
});

describe('loading opportunities', () => {
  it('recovers when the backend first returns a temporary error', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 1, title: 'Available fellowship', opportunity_type: 'fellowship' }],
          total: 1,
          total_pages: 1,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const pending = fetchOpportunities();
      await vi.advanceTimersByTimeAsync(2000);
      await pending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(grid.textContent).toContain('Available fellowship');
      expect(listingsError.style.display).toBe('none');
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('shows the retry panel without retrying a permanent API error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    vi.stubGlobal('fetch', fetchMock);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await fetchOpportunities();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(listingsError.style.display).toBe('block');
      expect(listingsErrorMessage.textContent).toContain('HTTP 404');
      expect(emptyState.style.display).toBe('none');
      expect(loading.style.display).toBe('none');
      expect(results.getAttribute('aria-busy')).toBe('false');
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps retrying temporary startup errors through the backend wake-up window', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 2, title: 'Recovered fellowship', opportunity_type: 'fellowship' }],
          total: 1,
          total_pages: 1,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const pending = fetchOpportunities();
      await vi.advanceTimersByTimeAsync(26_000);
      await pending;

      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(grid.textContent).toContain('Recovered fellowship');
      expect(listingsError.style.display).toBe('none');
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not abort a slow listings request while polling scrape status', async () => {
    vi.useFakeTimers();
    let resolveListings;
    let listingSignal;
    const fetchMock = vi.fn((url, options = {}) => {
      if (url.includes('/scraper/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ scraping_in_progress: false }) });
      }
      if (url.includes('/opportunities/?')) {
        const listingCall = fetchMock.mock.calls.filter(([requestUrl]) => requestUrl.includes('/opportunities/?')).length;
        if (listingCall === 1) {
          listingSignal = options.signal;
          return new Promise(resolve => { resolveListings = resolve; });
        }
        return Promise.resolve({ ok: true, json: async () => ({ data: [], total: 0, total_pages: 1 }) });
      }
      return Promise.resolve({ ok: false });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const pendingListings = fetchOpportunities();
      pollWhileScraping();
      await vi.advanceTimersByTimeAsync(5000);

      expect(listingSignal.aborted).toBe(false);
      expect(fetchMock.mock.calls.filter(([url]) => url.includes('/opportunities/?'))).toHaveLength(1);

      resolveListings({ ok: true, json: async () => ({ data: [], total: 0, total_pages: 1 }) });
      await pendingListings;
      expect(fetchMock.mock.calls.filter(([url]) => url.includes('/opportunities/?'))).toHaveLength(2);
    } finally {
      stopScrapePolling();
      vi.clearAllTimers();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('opportunity navigation', () => {
  it('marks the selected category for assistive technology', () => {
    syncNavPills('job');
    const buttons = [...document.querySelectorAll('.nav-pill')];
    expect(buttons.find(button => button.dataset.type === 'job').getAttribute('aria-pressed')).toBe('true');
    expect(buttons.find(button => button.dataset.type === '').getAttribute('aria-pressed')).toBe('false');
  });

  it('clears search and facets together', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [], total: 0, total_pages: 1 }),
    }));
    state.type = 'job';
    state.field = 'STEM';
    state.location = 'Africa';
    state.search = 'climate';
    searchInput.value = 'climate';
    $('fieldFilter').value = 'STEM';
    $('locationFilter').value = 'Africa';
    syncClearFilters();
    expect($('clearFilters').hidden).toBe(false);

    try {
      await clearFilters();
      expect(state).toMatchObject({ type: '', field: '', location: '', search: '', page: 1 });
      expect(searchInput.value).toBe('');
      expect($('fieldFilter').value).toBe('');
      expect($('locationFilter').value).toBe('');
      expect($('clearFilters').hidden).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('URL-backed navigation', () => {
  it('restores valid filters and preserves unrelated query parameters', () => {
    window.history.replaceState({}, '', '/?type=job&field=STEM&location=Africa&search=climate&sort=closing&page=3&campaign=summer#results');
    restoreStateFromUrl();

    expect(state).toMatchObject({
      type: 'job', field: 'STEM', location: 'Africa', search: 'climate', sort: 'closing', page: 3,
    });
    expect(searchInput.value).toBe('climate');
    expect($('fieldFilter').value).toBe('STEM');
    expect($('locationFilter').value).toBe('Africa');

    const params = new URLSearchParams(window.location.search);
    expect(params.get('campaign')).toBe('summer');
    expect(params.get('page')).toBe('3');
  });

  it('ignores invalid filter values and page numbers', () => {
    window.history.replaceState({}, '', '/?type=unknown&field=Other&location=Nowhere&sort=invalid&page=-2&campaign=kept');
    restoreStateFromUrl();

    expect(state).toMatchObject({ type: '', field: '', location: '', sort: 'newest', page: 1 });
    expect(new URLSearchParams(window.location.search).get('campaign')).toBe('kept');
    expect(new URLSearchParams(window.location.search).has('type')).toBe(false);
  });
});

/* Runs last in this file deliberately: bindEvents() wires up every listener
   on the page (search, filters, save modal, pagination, ...) for real, the
   same way DOMContentLoaded does in production, so it must not run before
   earlier tests that assume nothing is bound yet. */
describe('pagination click delegation (regression: CSP has no unsafe-inline)', () => {
  beforeAll(() => bindEvents());

  it('clicking a rendered page button actually changes the page', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [], total: 30, total_pages: 3 }),
    });
    state.page = 1;
    state.totalPages = 3;
    renderPagination(30);
    expect(pagination.querySelector('.page-btn.active').getAttribute('aria-current')).toBe('page');

    const nextBtn = [...pagination.querySelectorAll('.page-btn')]
      .find(b => b.textContent.includes('Next'));
    window.scrollTo = vi.fn();
    nextBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(state.page).toBe(2);
    expect(new URLSearchParams(window.location.search).get('page')).toBe('2');
  });

  it('restores filters when browser history changes', () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [], total: 24, total_pages: 2 }),
    }));
    window.history.replaceState({}, '', '/?type=job&field=STEM&search=history&page=2&campaign=back');
    window.dispatchEvent(new PopStateEvent('popstate'));

    expect(state).toMatchObject({ type: 'job', field: 'STEM', search: 'history', page: 2 });
    expect(new URLSearchParams(window.location.search).get('campaign')).toBe('back');
    vi.unstubAllGlobals();
  });
});
