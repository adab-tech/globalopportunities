# Search visibility and branding

## Search console checklist

1. Verify ownership of `https://globalopportunities.app/` in Google Search Console and Bing Webmaster Tools using their current verification instructions. Submit `https://globalopportunities.app/sitemap.xml` in each service.
2. Inspect the live homepage URL after deploying. Confirm the page loads successfully, the canonical points to the intended production domain, and the rendered page includes the opportunity listings. Check indexing and crawl reports periodically; submission does not guarantee indexing or rankings.
3. Keep the canonical URL, Open Graph URL, JSON-LD URL, `robots.txt` sitemap URL, and `sitemap.xml` in sync if the domain changes. Review `frontend/_headers` whenever the inline JSON-LD changes: its content hash is part of the content security policy.
4. Keep `/admin` and `/admin.html` crawlable so search engines can see their `noindex` directive; `noindex` is not a security control. Authentication remains necessary.
5. Monitor real search queries and improve page copy based on the audience rather than adding keyword lists. Verify the inbox in the footer and provider links before promoting them.

## Current limitation and next step

The homepage metadata is server-delivered, but listing cards are fetched and rendered by JavaScript. Some crawlers may render them, but it is not guaranteed; individual opportunities do not have indexable detail pages or URLs in the sitemap. Filter URLs are useful for users, but the canonical points to the homepage, so they should not be treated as separate SEO landing pages.

For stronger long-term discovery, consider server-rendered, individually addressable pages for approved, active listings, each with a unique title, summary, official-source link, canonical URL, and appropriate expiry handling. Add only genuinely accessible public pages to a generated sitemap, and validate any structured data against the relevant search-engine guidelines before deploying. Do not mark up third-party or expired opportunities as `JobPosting` without meeting those rules.

## Brand recommendations

- Keep **Global Opportunities** and the indigo circular mark for continuity; use the same name, visual identity, and tone across the public site and admin.
- Use a concise value proposition such as “Find your next opportunity worldwide,” with the concrete categories nearby. The name is descriptive but generic; check trademark and domain availability before considering a more distinctive name.
- Lead with trust: show source, eligibility and deadline where known; ask visitors to verify on the official source. Avoid claims that every listing has a known deadline or is fully funded.
- Consider a branded, accessible social-preview image after the visual identity is approved. Verify its URL and update social metadata and CSP deliberately rather than referencing an uncreated asset.