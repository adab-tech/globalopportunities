"""
Main scraping orchestrator.
Combines Google search discovery with direct site scraping,
deduplicates by URL, and persists results to the database.
"""

import logging
import re
from html import unescape
from typing import Any
from urllib.parse import urlparse

import requests
from sqlalchemy.orm import Session

from app.config import settings
from app.models import Opportunity
from app.scrapers.base_scraper import BaseScraper
from app.scrapers.deadline_utils import extract_deadline, parse_deadline_date
from app.scrapers.dedup import normalize_title
from app.scrapers.expiry import is_expired
from app.scrapers.google_scraper import GoogleScraper
from app.scrapers.keywords import (
    OPPORTUNITY_SITES,
    build_google_queries,
    detect_opportunity_type,
)
from app.scrapers.official_sources import GrantsGovIngestor
from app.scrapers.quality import is_low_quality_title
from app.scrapers.rss_ingest import RssIngestor
from app.scrapers.synopsis import build_synopsis
from app.scrapers.url_utils import clean_url

logger = logging.getLogger(__name__)

_FIRECRAWL_URL = "https://api.firecrawl.dev/v2/search"
_OFFICIAL_SOURCE_DOMAINS = (
    "usajobs.gov",
    "grants.gov",
    "nsf.gov",
    "nih.gov",
    "energy.gov",
    "nasa.gov",
    "usaid.gov",
    "state.gov",
    "fulbrightonline.org",
    "chevening.org",
    "daad.de",
    "eacea.ec.europa.eu",
    "cscuk.fcdo.gov.uk",
    "rhodeshouse.ox.ac.uk",
    "gatescambridge.org",
    "careers.un.org",
    "jobs.unicef.org",
    "jobs.undp.org",
    "jobs.who.int",
    "careers.worldbank.org",
    "ukri.org",
)
_FIRECRAWL_QUERIES = {
    "scholarship": "open international scholarship applications official program",
    "fellowship": "open fellowship applications official research program",
    "grant": "open grant funding opportunity official application deadline",
    "job": "open international job vacancy official careers apply",
}


class OpportunityScraper:
    def __init__(self, db: Session):
        self.db = db
        self.base = BaseScraper()
        self.google = GoogleScraper()
        self.stats = {"scraped": 0, "saved": 0, "errors": 0, "duplicates": 0}

    # ------------------------------------------------------------------
    # Database helpers
    # ------------------------------------------------------------------

    def _url_exists(self, url: str) -> bool:
        return (
            self.db.query(Opportunity).filter(Opportunity.url == url).first()
            is not None
        )

    def _is_cross_source_duplicate(self, title_normalized: str) -> bool:
        """True if an active opportunity with the same normalized title
        already exists (a repost of the same listing under a different
        URL) — see app/scrapers/dedup.py.
        """
        return (
            self.db.query(Opportunity)
            .filter(
                Opportunity.title_normalized == title_normalized,
                Opportunity.is_active.is_(True),
            )
            .first()
            is not None
        )

    def _save(self, data: dict[str, Any]) -> bool:
        """Persist one opportunity; silently skip duplicates, unsafe URLs, or empty titles."""
        url = clean_url(data.get("url"))
        title = (data.get("title") or "").strip()
        if not url or not title or len(title) < 5:
            return False
        if is_low_quality_title(title):
            return False
        if self._url_exists(url):
            return False

        title_normalized = normalize_title(title)
        if self._is_cross_source_duplicate(title_normalized):
            self.stats["duplicates"] += 1
            return False

        deadline_at = data.get("deadline_at")
        # Never activate something that's already expired — a stale
        # deadline or an old year baked into the title (common on scraped
        # listing pages that are really old blog posts) must not show.
        active = not is_expired(deadline_at, title)

        try:
            opp = Opportunity(
                title=title[:500],
                title_normalized=title_normalized,
                description=(data.get("description") or "")[:2000] or None,
                summary=data.get("summary"),
                opportunity_type=data.get("opportunity_type", "other"),
                field=data.get("field"),
                location=data.get("location"),
                deadline=data.get("deadline"),
                deadline_at=deadline_at,
                url=url[:2000],
                source_name=data.get("source_name"),
                tags=data.get("tags"),
                is_active=active,
                # Open web-search discovery is a low-trust source — never
                # auto-publish; a human must approve it in the admin
                # moderation queue first (see routes/moderation.py).
                review_status="pending",
            )
            self.db.add(opp)
            self.db.commit()
            self.stats["saved"] += 1
            return True
        except Exception as exc:
            logger.error(f"DB save error: {exc}")
            self.db.rollback()
            self.stats["errors"] += 1
            return False

    # ------------------------------------------------------------------
    # Page parsing
    # ------------------------------------------------------------------

    def _parse_page(self, url: str, opportunity_type: str) -> dict[str, Any] | None:
        """Fetch URL and extract opportunity metadata."""
        soup = self.base.fetch_page(url)
        if not soup:
            return None

        self.stats["scraped"] += 1
        full_text = soup.get_text(separator=" ")

        title = self.base.get_page_title(soup)
        description = self.base.get_page_description(soup)
        combined = f"{title or ''} {description or ''} {full_text[:3000]}"

        field = self.base.extract_field(combined)
        location = self.base.extract_location(combined)
        deadline = self.base.extract_deadline(full_text)

        return {
            "title": title,
            "description": description,
            "summary": build_synopsis(
                title or "", opportunity_type, field, location, deadline, description
            ),
            "opportunity_type": opportunity_type,
            "field": field,
            "location": location,
            "deadline": deadline,
            "deadline_at": parse_deadline_date(deadline),
            "url": url,
            "source_name": self.base.get_domain_name(url),
        }

    # ------------------------------------------------------------------
    # Scraping strategies
    # ------------------------------------------------------------------

    def scrape_via_google(
        self,
        opportunity_type: str,
        extra_keywords: list[str] | None = None,
        max_count: int = 20,
    ) -> int:
        """Discover URLs through Google search and scrape each one."""
        queries = build_google_queries(opportunity_type, extra_keywords)
        count = 0
        seen: set = set()

        for query in queries:
            if count >= max_count:
                break
            logger.info(f"[Google] Query: {query}")
            urls = self.google.search(query, num_results=settings.MAX_RESULTS_PER_QUERY)

            for url in urls:
                if count >= max_count:
                    break
                if url in seen or self._url_exists(url):
                    continue
                seen.add(url)

                data = self._parse_page(url, opportunity_type)
                if data and self._save(data):
                    count += 1
                    logger.info(f"  ✓ Saved: {data['title'][:70]}")

        return count

    @staticmethod
    def _is_official_source_url(url: str) -> bool:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        return parsed.scheme == "https" and any(
            host == domain or host.endswith(f".{domain}")
            for domain in _OFFICIAL_SOURCE_DOMAINS
        )

    @staticmethod
    def _clean_firecrawl_text(value: Any) -> str:
        if not isinstance(value, str):
            return ""
        text = unescape(value)
        text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
        text = re.sub(r"<[^>]+>", " ", text)
        text = re.sub(r"[*_#`>]+", " ", text)
        return re.sub(r"\s+", " ", text).strip()

    def discover_official_with_firecrawl(self) -> dict[str, int]:
        """Find candidate pages on official domains; candidates remain pending review."""
        stats = {"queries": 0, "results": 0, "saved": 0, "errors": 0}
        if not settings.FIRECRAWL_API_KEY:
            return stats

        for opportunity_type, query in _FIRECRAWL_QUERIES.items():
            try:
                response = requests.post(
                    _FIRECRAWL_URL,
                    headers={
                        "Authorization": f"Bearer {settings.FIRECRAWL_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "query": query,
                        "limit": settings.FIRECRAWL_SEARCH_RESULTS_PER_TYPE,
                        "includeDomains": list(_OFFICIAL_SOURCE_DOMAINS),
                        "scrapeOptions": {"formats": [{"type": "markdown"}]},
                    },
                    timeout=settings.REQUEST_TIMEOUT,
                )
                response.raise_for_status()
                payload = response.json()
                if not isinstance(payload, dict) or payload.get("success") is not True:
                    logger.warning("Firecrawl search failed for %s", opportunity_type)
                    stats["errors"] += 1
                    continue
            except (requests.RequestException, ValueError) as exc:
                logger.warning("Firecrawl search failed for %s: %s", opportunity_type, exc)
                stats["errors"] += 1
                continue

            stats["queries"] += 1
            data = payload.get("data")
            results = data.get("web", []) if isinstance(data, dict) else []
            if not isinstance(results, list):
                continue

            for result in results:
                if not isinstance(result, dict):
                    continue
                url = clean_url(result.get("url"))
                if not url or not self._is_official_source_url(url):
                    continue

                title = self._clean_firecrawl_text(result.get("title"))
                if not title:
                    continue
                source_text = self._clean_firecrawl_text(
                    result.get("markdown")
                    or result.get("content")
                    or result.get("description")
                    or result.get("snippet")
                )
                detected_type = detect_opportunity_type(
                    title, default="other", details=source_text
                )
                if detected_type not in {"other", opportunity_type}:
                    continue

                deadline = extract_deadline(source_text)
                description = source_text[:2000] or None
                host = urlparse(url).hostname or "Official source"
                item = {
                    "title": title,
                    "description": description,
                    "summary": build_synopsis(
                        title, opportunity_type, deadline=deadline,
                        description=description,
                    ),
                    "opportunity_type": opportunity_type,
                    "field": None,
                    "location": None,
                    "deadline": deadline,
                    "deadline_at": parse_deadline_date(deadline),
                    "url": url,
                    "source_name": host,
                }
                stats["results"] += 1
                if self._save(item):
                    stats["saved"] += 1

        return stats

    def scrape_known_sites(self, opportunity_type: str) -> int:
        """Scrape curated listing pages and follow article links."""
        count = 0
        for site_url in OPPORTUNITY_SITES.get(opportunity_type, []):
            logger.info(f"[Site] Scraping: {site_url}")
            soup = self.base.fetch_page(site_url)
            if not soup:
                continue

            # Extract article links from common CMS patterns
            links = []
            for a in soup.select(
                "article a, .entry-title a, h2 a, h3 a, .post-title a, .listing-title a"
            ):
                href = a.get("href", "")
                if href.startswith("http") and not self._url_exists(href):
                    links.append(href)

            for url in links[:10]:          # max 10 articles per listing page
                data = self._parse_page(url, opportunity_type)
                if data and self._save(data):
                    count += 1
                    logger.info(f"  ✓ Saved: {data['title'][:70]}")

        return count

    # ------------------------------------------------------------------
    # Public entry point
    # ------------------------------------------------------------------

    def run(
        self,
        opportunity_types: list[str] | None = None,
        extra_keywords: list[str] | None = None,
        max_results: int = 50,
    ) -> dict:
        """Run the full scraping pipeline for all requested types."""
        if not opportunity_types:
            opportunity_types = ["scholarship", "fellowship", "grant", "job"]

        rss_stats = RssIngestor(self.db).run(
            max_entries_per_feed=settings.RSS_MAX_ENTRIES_PER_FEED
        )
        logger.info("RSS ingest → %s new items (%s)", rss_stats.get("saved", 0), rss_stats)
        grants_stats = GrantsGovIngestor(self.db).run()
        logger.info(
            "Grants.gov ingest → %s new items (%s)",
            grants_stats.get("saved", 0),
            grants_stats,
        )

        max_per_type = max(10, max_results // len(opportunity_types))

        for opp_type in opportunity_types:
            logger.info(f"=== Starting scrape: {opp_type.upper()} ===")

            direct = self.scrape_known_sites(opp_type)
            logger.info(f"  Known sites → {direct} new items")

            via_google = self.scrape_via_google(opp_type, extra_keywords, max_per_type)
            logger.info(f"  Google search → {via_google} new items")

        logger.info(f"Scrape complete. Stats: {self.stats}")
        return self.stats
