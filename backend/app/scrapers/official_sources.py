"""Ingest posted federal funding opportunities from the Grants.gov public API."""

import logging
from typing import Any

import requests
from sqlalchemy.orm import Session

from app.config import settings
from app.scrapers.deadline_utils import parse_deadline_date
from app.scrapers.rss_ingest import RssIngestor
from app.scrapers.synopsis import build_synopsis

logger = logging.getLogger(__name__)

_SEARCH_URL = "https://api.grants.gov/v1/api/search2"
_DETAIL_URL = "https://api.grants.gov/v1/api/fetchOpportunity"
_DETAIL_PAGE_URL = "https://www.grants.gov/search-results-detail"


class GrantsGovIngestor:
    """Fetch open federal grant notices without requiring an API key."""

    def __init__(self, db: Session):
        self.db = db
        self.writer = RssIngestor(db)
        self.stats = {"searched": 0, "saved": 0, "errors": 0, "duplicates": 0}

    def _post(self, url: str, payload: dict[str, Any]) -> dict[str, Any]:
        response = requests.post(url, json=payload, timeout=settings.REQUEST_TIMEOUT)
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError("Grants.gov returned an invalid response")
        return body

    def _already_ingested(self, url: str) -> bool:
        return self.writer._url_exists(url)

    def run(self, max_results: int | None = None) -> dict[str, int]:
        limit = max_results or settings.OFFICIAL_SOURCE_MAX_RESULTS
        try:
            response = self._post(
                _SEARCH_URL,
                {
                    "oppStatuses": "posted",
                    "rows": max(1, min(limit, 100)),
                    "startRecordNum": 0,
                },
            )
        except (requests.RequestException, ValueError) as exc:
            logger.warning("Grants.gov opportunity search failed: %s", exc)
            self.stats["errors"] += 1
            return self.stats

        if response.get("errorcode") != 0:
            logger.warning("Grants.gov opportunity search returned an error")
            self.stats["errors"] += 1
            return self.stats

        data = response.get("data")
        hits = data.get("oppHits", []) if isinstance(data, dict) else []
        if not isinstance(hits, list):
            logger.warning("Grants.gov opportunity search returned invalid results")
            self.stats["errors"] += 1
            return self.stats

        self.stats["searched"] = len(hits)
        for hit in hits:
            if not isinstance(hit, dict):
                continue
            opportunity_id = str(hit.get("id", ""))
            if not opportunity_id.isdigit():
                continue

            url = f"{_DETAIL_PAGE_URL}/{opportunity_id}"
            if self._already_ingested(url):
                continue

            title = str(hit.get("title") or "").strip()
            if not title:
                continue

            description = None
            try:
                details = self._post(
                    _DETAIL_URL, {"opportunityId": int(opportunity_id)}
                )
                if details.get("errorcode") == 0:
                    detail_data = details.get("data")
                    synopsis = (
                        detail_data.get("synopsis")
                        if isinstance(detail_data, dict)
                        else None
                    )
                    if isinstance(synopsis, dict):
                        description = synopsis.get("synopsisDesc")
            except (requests.RequestException, ValueError) as exc:
                logger.warning(
                    "Grants.gov details unavailable for opportunity %s: %s",
                    opportunity_id,
                    exc,
                )
                self.stats["errors"] += 1

            agency = str(hit.get("agency") or "U.S. federal agency").strip()
            deadline = str(hit.get("closeDate") or "").strip() or None
            description = str(description or "").strip() or None
            summary = build_synopsis(
                title, "grant", location="USA", deadline=deadline,
                description=description,
            )
            if not description:
                summary = (
                    f"Official U.S. federal funding opportunity from {agency}. "
                    "Check the notice for eligibility and application details."
                )

            saved = self.writer._save(
                {
                    "title": title,
                    "description": description,
                    "summary": summary,
                    "opportunity_type": "grant",
                    "field": None,
                    "location": "USA",
                    "deadline": deadline,
                    "deadline_at": parse_deadline_date(deadline),
                    "url": url,
                    "source_name": agency,
                }
            )
            if saved:
                self.stats["saved"] += 1
            else:
                self.stats["duplicates"] += 1

        return self.stats
