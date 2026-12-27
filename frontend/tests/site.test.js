import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readFrontendFile = (name) => readFileSync(path.join(frontendDir, name), 'utf8');
const parseHtml = (markup) => new DOMParser().parseFromString(markup, 'text/html');
const publicHtml = readFrontendFile('index.html');
const publicPage = parseHtml(publicHtml);
const adminPage = parseHtml(readFrontendFile('admin.html'));
const robots = readFrontendFile('robots.txt');
const sitemap = readFrontendFile('sitemap.xml');

function hasAccessibleName(page, id) {
  const control = page.getElementById(id);
  if (!control) return false;
  if (control.getAttribute('aria-label') || control.getAttribute('aria-labelledby')) return true;
  return [...page.querySelectorAll('label')].some(label => label.htmlFor === id);
}

describe('public page metadata and navigation', () => {
  it('describes the service consistently for search and link previews', () => {
    const canonical = publicPage.querySelector('link[rel="canonical"]')?.href;
    const description = publicPage.querySelector('meta[name="description"]')?.content || '';

    expect(publicPage.title).toContain('Scholarships');
    expect(publicPage.title).toContain('Worldwide');
    expect(description).toContain('scholarships');
    expect(description).toContain('official source');
    expect(publicPage.querySelector('meta[property="og:url"]')?.content).toBe(canonical);
    expect(publicPage.querySelector('meta[name="twitter:card"]')?.content).toBe('summary');
    expect(canonical).toBe('https://globalopportunities.app/');
  });

  it('keeps the canonical page crawlable and listed in the sitemap', () => {
    const sitemapUrl = sitemap.match(/<loc>(.*?)<\/loc>/)?.[1];

    expect(publicPage.querySelector('meta[name="robots"]')?.content).toMatch(/index/i);
    expect(robots).toContain('Allow: /');
    expect(robots).not.toMatch(/Disallow:\s*\/admin/i);
    expect(sitemapUrl).toBe(publicPage.querySelector('link[rel="canonical"]')?.href);
  });

  it('provides clear browse paths and accessible public controls', () => {
    expect(publicPage.querySelector('h1')?.textContent.toLowerCase()).toContain('scholarships');
    expect(publicPage.querySelector('header a[href="#results"]')).not.toBeNull();
    expect(publicPage.querySelector('footer a[href="#results"]')).not.toBeNull();
    expect(publicPage.querySelector('footer a[href="#top"]')).not.toBeNull();
    expect(hasAccessibleName(publicPage, 'searchInput')).toBe(true);
    expect(hasAccessibleName(publicPage, 'saveEmailInput')).toBe(true);
  });

  it('shows the required Grants.gov non-endorsement notice', () => {
    const notice = 'This product uses the Grants.gov API but is not endorsed or certified by the U.S. Department of Health and Human Services.';

    expect(publicPage.querySelector('.footer-attribution')?.textContent).toContain(notice);
    expect(adminPage.querySelector('.footer-attribution')?.textContent).toContain(notice);
    expect(publicPage.querySelector('.footer-attribution a')?.href).toBe('https://grants.gov/api/terms-conditions');
    expect(adminPage.querySelector('.footer-attribution a')?.href).toBe('https://grants.gov/api/terms-conditions');
  });
});

describe('admin page usability and indexing', () => {
  it('is clearly branded, links back to public listings, and stays out of search results', () => {
    expect(adminPage.title).toContain('Global Opportunities');
    expect(adminPage.querySelector('h1')?.textContent.toLowerCase()).toContain('admin');
    expect(adminPage.querySelector('meta[name="robots"]')?.content).toMatch(/noindex/i);
    expect(adminPage.querySelector('a[href="/"]')).not.toBeNull();
  });

  it('labels sign-in and listing search controls', () => {
    expect(hasAccessibleName(adminPage, 'emailInput')).toBe(true);
    expect(hasAccessibleName(adminPage, 'passwordInput')).toBe(true);
    expect(hasAccessibleName(adminPage, 'totpInput')).toBe(true);
    expect(hasAccessibleName(adminPage, 'trendsRange')).toBe(true);
    expect(hasAccessibleName(adminPage, 'listingsSearch')).toBe(true);
  });
});