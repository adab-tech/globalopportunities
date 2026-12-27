"""Import a small batch of posted federal grant opportunities from Grants.gov."""

import logging
import time
from collections.abc import Callable
from datetime import date
from html import unescape
from typing import Any

import requests
from bs4 import BeautifulSoup

from app.config import settings
from app.scrapers.deadline_utils import parse_deadline_date
from app.scrapers.url_utils import clean_url

logger = logging.getLogger(__name__)

SEARCH_URL = "https://api.grants.gov/v1/api/search2"
DETAIL_URL = "https://api.grants.gov/v1/api/fetchOpportunity"
OPPORTUNITY_URL = "https://www.grants.gov/search-results-detail/{}"
MAX_RESULTS_PER_RUN = 50


def _plain_text(value: Any, limit: int) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = BeautifulSoup(unescape(value), "html.parser").get_text(" ", strip=True)
    text = " ".join(text.split())
    return text[:limit] or None


def _response_data(body: Any) -> dict[str, Any] | None:
    if not isinstance(body, dict) or str(body.get("errorcode")) != "0":
        return None
    data = body.get("data")
    return data if isinstance(data, dict) else None


class GrantsGovScraper:
    """Fetch and normalize posted opportunities; persistence remains in the pipeline."""

    def __init__(self):
        self.stats = {"searched": 0, "details": 0, "errors": 0, "duplicates": 0, "skipped": 0}

    @staticmethod
    def _timeout() -> int:
        return max(1, min(int(settings.REQUEST_TIMEOUT), 30))

    def _post(self, url: str, payload: dict[str, Any]) -> Any:
        response = requests.post(url, json=payload, timeout=self._timeout())
        response.raise_for_status()
        return response.json()

    def _normalize_detail(self, hit: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
        opportunity_id = str(hit["id"])
        if str(data.get("id")) != opportunity_id:
            return None

        synopsis = data.get("synopsis")
        if not isinstance(synopsis, dict):
            return None

        title = _plain_text(data.get("opportunityTitle") or hit.get("title"), 500)
        if not title or len(title) < 5:
            return None

        applicant_types = []
        raw_types = synopsis.get("applicantTypes")
        if isinstance(raw_types, list):
            for applicant_type in raw_types:
                raw_description = (
                    applicant_type.get("description")
                    if isinstance(applicant_type, dict)
                    else applicant_type
                )
                description = _plain_text(raw_description, 300)
                if description and description not in applicant_types:
                    applicant_types.append(description)

        eligibility_narrative = _plain_text(
            synopsis.get("applicantEligibilityDesc")
            or synopsis.get("applicantEligibilityDescription"),
            1500,
        )
        if not applicant_types and not eligibility_narrative:
            return None

        agency = _plain_text(synopsis.get("agencyName") or hit.get("agencyName") or hit.get("agency"), 200)
        synopsis_text = _plain_text(
            synopsis.get("synopsisDesc") or synopsis.get("description"), 1500
        )
        description_parts = [
            f"Grants.gov synopsis: {synopsis_text}"
            if synopsis_text
            else "No program summary was supplied in the Grants.gov record."
        ]
        if agency:
            description_parts.append(f"Agency: {agency}")
        if applicant_types:
            description_parts.append(
                "Eligibility as listed by Grants.gov: " + "; ".join(applicant_types)
            )
        if eligibility_narrative:
            label = "Additional eligibility information from Grants.gov" if applicant_types else (
                "Eligibility information from Grants.gov"
            )
            description_parts.append(f"{label}: {eligibility_narrative}")

        raw_close_date = hit.get("closeDate")
        deadline_at: date | None = parse_deadline_date(str(raw_close_date)) if raw_close_date else None
        if raw_close_date and deadline_at is None:
            description_parts.append(
                "The source close date could not be parsed; verify the deadline on Grants.gov."
            )
        deadline = deadline_at.isoformat() if deadline_at else None
        full_description = "\n\n".join(description_parts)[:2000]

        raw_categories = synopsis.get("fundingActivityCategories")
        categories = []
        if isinstance(raw_categories, list):
            for category in raw_categories:
                raw_category = category.get("description") if isinstance(category, dict) else category
                category_name = _plain_text(raw_category, 100)
                if category_name and category_name not in categories:
                    categories.append(category_name)
        field = ", ".join(categories)[:200] or None

        url = clean_url(OPPORTUNITY_URL.format(opportunity_id))
        if not url:
            return None

        return {
            "title": title,
            "description": full_description,
            "summary": synopsis_text if synopsis_text and len(synopsis_text) <= 300 else None,
            "opportunity_type": "grant",
            "field": field,
            # Grants.gov's federal scope does not establish who or where can apply.
            "location": None,
            "deadline": deadline,
            "deadline_at": deadline_at,
            "url": url,
            "source_name": "Grants.gov",
            "tags": "US federal funding, Grants.gov",
        }

    def fetch_opportunities(
        self,
        max_results: int | None = None,
        should_skip: Callable[[str, str], bool] | None = None,
    ) -> list[dict[str, Any]]:
        """Return normalized records, skipping malformed, duplicate, or ineligible hits."""
        configured_limit = int(settings.GRANTS_GOV_MAX_RESULTS)
        requested_limit = configured_limit if max_results is None else int(max_results)
        limit = max(1, min(requested_limit, configured_limit, MAX_RESULTS_PER_RUN))
        payload = {
            "rows": limit,
            "startRecordNum": 0,
            "keyword": "",
            "oppNum": "",
            "eligibilities": "",
            "agencies": "",
            "oppStatuses": "posted",
            "aln": "",
            "fundingCategories": "",
        }

        try:
            search_data = _response_data(self._post(SEARCH_URL, payload))
        except Exception as exc:
            logger.warning("Grants.gov search failed: %s", type(exc).__name__)
            self.stats["errors"] += 1
            return []
        if search_data is None or not isinstance(search_data.get("oppHits"), list):
            logger.warning("Grants.gov search returned a malformed response")
            self.stats["errors"] += 1
            return []

        opportunities: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        detail_requests = 0
        for hit in search_data["oppHits"][:limit]:
            self.stats["searched"] += 1
            if not isinstance(hit, dict):
                self.stats["skipped"] += 1
                continue

            raw_id = hit.get("id")
            title = _plain_text(hit.get("title"), 500)
            if (
                not str(raw_id or "").isdigit()
                or not title
                or len(title) < 5
                or str(hit.get("oppStatus", "")).lower() != "posted"
                or hit.get("docType", "synopsis") != "synopsis"
            ):
                self.stats["skipped"] += 1
                continue

            opportunity_id = str(raw_id)
            if opportunity_id in seen_ids:
                self.stats["duplicates"] += 1
                continue
            seen_ids.add(opportunity_id)
            opportunity_url = clean_url(OPPORTUNITY_URL.format(opportunity_id))
            if not opportunity_url:
                self.stats["skipped"] += 1
                continue
            if should_skip and should_skip(opportunity_url, title):
                self.stats["duplicates"] += 1
                continue

            close_date = hit.get("closeDate")
            parsed_close_date = parse_deadline_date(str(close_date)) if close_date else None
            if parsed_close_date and parsed_close_date < date.today():
                self.stats["skipped"] += 1
                continue

            if detail_requests:
                delay = float(settings.GRANTS_GOV_REQUEST_DELAY_SECONDS)
                if delay:
                    time.sleep(delay)
            detail_requests += 1
            self.stats["details"] += 1
            try:
                detail_data = _response_data(
                    self._post(DETAIL_URL, {"opportunityId": int(opportunity_id)})
                )
            except Exception as exc:
                logger.warning("Grants.gov detail request failed: %s", type(exc).__name__)
                self.stats["errors"] += 1
                continue
            if detail_data is None:
                logger.warning("Grants.gov detail returned a malformed response for %s", opportunity_id)
                self.stats["errors"] += 1
                continue

            record = self._normalize_detail(hit, detail_data)
            if not record:
                self.stats["skipped"] += 1
                continue
            opportunities.append(record)

        return opportunities
