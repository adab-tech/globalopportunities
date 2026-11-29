from unittest.mock import Mock, patch

from requests import Timeout

from app.config import settings
from app.database import SessionLocal
from app.models import Opportunity
from app.scrapers.official_sources import GrantsGovIngestor
from app.scrapers.opportunity_scraper import OpportunityScraper


def _response(body):
    response = Mock()
    response.json.return_value = body
    response.raise_for_status.return_value = None
    return response


def test_grants_gov_ingests_open_official_notice():
    db = SessionLocal()
    url = "https://www.grants.gov/search-results-detail/987654"
    try:
        db.query(Opportunity).filter(Opportunity.url == url).delete()
        db.commit()
        search_response = _response({
            "errorcode": 0,
            "data": {
                "oppHits": [{
                    "id": "987654",
                    "title": "Community Research Grant Program",
                    "agency": "National Research Agency",
                    "closeDate": "12/31/2099",
                }]
            },
        })
        detail_response = _response({
            "errorcode": 0,
            "data": {
                "synopsis": {
                    "synopsisDesc": (
                        "This program supports community-led research projects "
                        "that address local environmental and public health needs."
                    )
                }
            },
        })

        with patch(
            "app.scrapers.official_sources.requests.post",
            side_effect=[search_response, detail_response],
        ) as post:
            stats = GrantsGovIngestor(db).run(max_results=5)

        row = db.query(Opportunity).filter(Opportunity.url == url).one()
        assert stats["saved"] == 1
        assert row.opportunity_type == "grant"
        assert row.source_name == "National Research Agency"
        assert row.deadline == "12/31/2099"
        assert row.review_status == "approved"
        assert post.call_args_list[0].kwargs["json"]["oppStatuses"] == "posted"
    finally:
        db.close()


def test_grants_gov_search_failure_is_nonfatal():
    db = SessionLocal()
    try:
        with patch(
            "app.scrapers.official_sources.requests.post",
            side_effect=Timeout("temporary outage"),
        ):
            stats = GrantsGovIngestor(db).run()
        assert stats["saved"] == 0
        assert stats["errors"] == 1
    finally:
        db.close()


def test_firecrawl_official_discovery_is_disabled_without_key(monkeypatch):
    db = SessionLocal()
    try:
        monkeypatch.setattr(settings, "FIRECRAWL_API_KEY", None)
        with patch("app.scrapers.opportunity_scraper.requests.post") as post:
            stats = OpportunityScraper(db).discover_official_with_firecrawl()
        assert stats == {"queries": 0, "results": 0, "saved": 0, "errors": 0}
        post.assert_not_called()
    finally:
        db.close()


def test_firecrawl_results_are_limited_to_official_domains_and_moderated(monkeypatch):
    db = SessionLocal()
    url = "https://www.nsf.gov/funding/opportunities/community-research"
    try:
        db.query(Opportunity).filter(Opportunity.url == url).delete()
        db.commit()
        monkeypatch.setattr(settings, "FIRECRAWL_API_KEY", "test-key")
        response = _response({
            "success": True,
            "data": {
                "web": [{
                    "url": url,
                    "title": "Community Research Grant Opportunity",
                    "description": (
                        "This program funds community-led projects. "
                        "Application deadline: December 31, 2099."
                    ),
                }]
            },
        })

        with patch(
            "app.scrapers.opportunity_scraper.requests.post",
            return_value=response,
        ) as post:
            stats = OpportunityScraper(db).discover_official_with_firecrawl()

        row = db.query(Opportunity).filter(Opportunity.url == url).one()
        request = post.call_args.kwargs
        assert stats["saved"] == 1
        assert "nsf.gov" in request["json"]["includeDomains"]
        assert request["headers"]["Authorization"] == "Bearer test-key"
        assert row.opportunity_type == "grant"
        assert row.review_status == "pending"
        assert row.deadline == "December 31, 2099"
    finally:
        db.close()


def test_firecrawl_rejects_non_official_domains(monkeypatch):
    db = SessionLocal()
    try:
        monkeypatch.setattr(settings, "FIRECRAWL_API_KEY", "test-key")
        response = _response({
            "success": True,
            "data": {
                "web": [{
                    "url": "https://nsf.gov.example.com/funding",
                    "title": "Community Research Grant Opportunity",
                    "description": "A program that funds community-led research.",
                }]
            },
        })
        with patch(
            "app.scrapers.opportunity_scraper.requests.post",
            return_value=response,
        ):
            stats = OpportunityScraper(db).discover_official_with_firecrawl()
        assert stats["results"] == 0
        assert (
            db.query(Opportunity)
            .filter(Opportunity.url == "https://nsf.gov.example.com/funding")
            .count()
            == 0
        )
    finally:
        db.close()
