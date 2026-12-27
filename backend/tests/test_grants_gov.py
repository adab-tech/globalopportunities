from datetime import date, timedelta
from unittest.mock import patch

from app.database import SessionLocal
from app.models import Opportunity
from app.scrapers.grants_gov import GrantsGovScraper
from app.scrapers.opportunity_scraper import OpportunityScraper

_TEST_URL_PREFIX = "https://www.grants.gov/search-results-detail/990000"


class FakeResponse:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        return None

    def json(self):
        return self.body


def _search_response(opportunity_id="990000", **overrides):
    hit = {
        "id": opportunity_id,
        "title": "Community Health Research Grant Program",
        "agencyName": "National Health Agency",
        "oppStatus": "posted",
        "docType": "synopsis",
        "closeDate": (date.today() + timedelta(days=90)).strftime("%m/%d/%Y"),
    }
    hit.update(overrides)
    return {"errorcode": 0, "data": {"oppHits": [hit]}}


def _detail_response(opportunity_id=990000, **synopsis_overrides):
    synopsis = {
        "agencyName": "National Health Agency",
        "synopsisDesc": "This program supports community health research projects.",
        "applicantTypes": [{"id": "25", "description": "Others (see eligibility text)"}],
        "applicantEligibilityDesc": "Eligible applicants are community organizations.",
        "fundingActivityCategories": [{"description": "Health"}],
    }
    synopsis.update(synopsis_overrides)
    return {
        "errorcode": 0,
        "data": {
            "id": opportunity_id,
            "opportunityTitle": "Community Health Research Grant Program",
            "synopsis": synopsis,
        },
    }


def test_fetches_posted_details_and_preserves_eligibility_and_deadline(monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "GRANTS_GOV_MAX_RESULTS", 2)
    responses = [FakeResponse(_search_response()), FakeResponse(_detail_response())]
    with patch("app.scrapers.grants_gov.requests.post", side_effect=responses) as post, patch(
        "app.scrapers.grants_gov.time.sleep"
    ):
        scraper = GrantsGovScraper()
        records = scraper.fetch_opportunities(max_results=20)

    assert len(records) == 1
    assert records[0]["opportunity_type"] == "grant"
    assert records[0]["source_name"] == "Grants.gov"
    assert records[0]["url"] == _TEST_URL_PREFIX
    assert records[0]["deadline_at"] == date.today() + timedelta(days=90)
    assert "community organizations" in records[0]["description"]
    assert "Others (see eligibility text)" in records[0]["description"]
    assert "National Health Agency" in records[0]["description"]
    assert records[0]["summary"] == "This program supports community health research projects."
    assert "open internationally" not in records[0]["description"]
    assert records[0]["location"] is None
    assert post.call_args_list[0].kwargs["json"]["oppStatuses"] == "posted"
    assert post.call_args_list[0].kwargs["json"]["rows"] == 2
    assert post.call_args_list[1].kwargs["json"] == {"opportunityId": 990000}


def test_skips_existing_search_hits_without_fetching_details():
    response = FakeResponse(_search_response())
    with patch("app.scrapers.grants_gov.requests.post", return_value=response) as post:
        scraper = GrantsGovScraper()
        records = scraper.fetch_opportunities(should_skip=lambda url, title: True)

    assert records == []
    assert post.call_count == 1
    assert scraper.stats["duplicates"] == 1


def test_rejects_malformed_and_ineligible_details_without_claiming_eligibility():
    responses = [
        FakeResponse(_search_response()),
        FakeResponse(_detail_response(applicantTypes=[], applicantEligibilityDesc="")),
    ]
    with patch("app.scrapers.grants_gov.requests.post", side_effect=responses), patch(
        "app.scrapers.grants_gov.time.sleep"
    ):
        scraper = GrantsGovScraper()
        records = scraper.fetch_opportunities()

    assert records == []
    assert scraper.stats["skipped"] == 1


def test_missing_source_synopsis_does_not_invent_a_summary():
    responses = [
        FakeResponse(_search_response()),
        FakeResponse(_detail_response(synopsisDesc="")),
    ]
    with patch("app.scrapers.grants_gov.requests.post", side_effect=responses), patch(
        "app.scrapers.grants_gov.time.sleep"
    ):
        records = GrantsGovScraper().fetch_opportunities()

    assert len(records) == 1
    assert records[0]["summary"] is None
    assert "No program summary was supplied" in records[0]["description"]
    assert "internationally" not in records[0]["description"]


def test_api_failure_is_isolated_and_reported():
    with patch("app.scrapers.grants_gov.requests.post", side_effect=TimeoutError):
        scraper = GrantsGovScraper()
        assert scraper.fetch_opportunities() == []

    assert scraper.stats["errors"] == 1


def test_malformed_search_response_is_rejected():
    with patch(
        "app.scrapers.grants_gov.requests.post",
        return_value=FakeResponse({"errorcode": 0, "data": {"oppHits": "not-a-list"}}),
    ):
        scraper = GrantsGovScraper()
        assert scraper.fetch_opportunities() == []

    assert scraper.stats["errors"] == 1


def test_detail_outage_does_not_abort_or_create_a_partial_record():
    responses = [FakeResponse(_search_response()), TimeoutError()]
    with patch("app.scrapers.grants_gov.requests.post", side_effect=responses), patch(
        "app.scrapers.grants_gov.time.sleep"
    ):
        scraper = GrantsGovScraper()
        assert scraper.fetch_opportunities() == []

    assert scraper.stats["errors"] == 1
    assert scraper.stats["details"] == 1


def test_expired_posted_search_hit_is_skipped_before_detail_request():
    yesterday = (date.today() - timedelta(days=1)).strftime("%m/%d/%Y")
    with patch(
        "app.scrapers.grants_gov.requests.post",
        return_value=FakeResponse(_search_response(closeDate=yesterday)),
    ) as post:
        scraper = GrantsGovScraper()
        assert scraper.fetch_opportunities() == []

    assert post.call_count == 1
    assert scraper.stats["skipped"] == 1


def test_opportunity_pipeline_imports_pending_once_and_skips_duplicate_rerun(monkeypatch):
    from app.config import settings

    db = SessionLocal()
    try:
        db.query(Opportunity).filter(Opportunity.url == "https://www.grants.gov/search-results-detail/990001").delete()
        db.commit()
        monkeypatch.setattr(settings, "GRANTS_GOV_ENABLED", True)
        search = _search_response(opportunity_id="990001")
        search["data"]["oppHits"][0]["title"] = "Community Health Pipeline Grant Test"
        details = _detail_response(opportunity_id=990001)
        details["data"]["opportunityTitle"] = "Community Health Pipeline Grant Test"
        details["data"]["synopsis"]["synopsisDesc"] = (
            "A grant supporting community health work across the country."
        )
        response_sequence = [
            FakeResponse(search),
            FakeResponse(details),
            FakeResponse(search),
        ]
        scraper = OpportunityScraper(db)
        with patch("app.scrapers.grants_gov.requests.post", side_effect=response_sequence) as post, patch(
            "app.scrapers.grants_gov.time.sleep"
        ), patch("app.scrapers.opportunity_scraper.RssIngestor.run", return_value={"saved": 0}), patch.object(
            scraper, "scrape_known_sites", return_value=0
        ), patch.object(scraper, "scrape_via_google", return_value=0):
            scraper.run(opportunity_types=["grant"])
            scraper.run(opportunity_types=["grant"])

        row = db.query(Opportunity).filter(
            Opportunity.url == "https://www.grants.gov/search-results-detail/990001"
        ).first()
        assert row is not None
        assert row.review_status == "pending"
        assert "Eligible applicants" in row.description
        assert post.call_count == 3
    finally:
        db.query(Opportunity).filter(
            Opportunity.url == "https://www.grants.gov/search-results-detail/990001"
        ).delete(synchronize_session=False)
        db.commit()
        db.close()


def test_pipeline_respects_grants_gov_disable_switch(monkeypatch):
    from app.config import settings

    db = SessionLocal()
    try:
        monkeypatch.setattr(settings, "GRANTS_GOV_ENABLED", False)
        scraper = OpportunityScraper(db)
        with patch(
            "app.scrapers.opportunity_scraper.RssIngestor.run", return_value={"saved": 0}
        ), patch.object(
            scraper, "scrape_grants_gov", side_effect=AssertionError("disabled source was called")
        ), patch.object(scraper, "scrape_known_sites", return_value=0), patch.object(
            scraper, "scrape_via_google", return_value=0
        ):
            scraper.run(opportunity_types=["grant"])
    finally:
        db.close()
