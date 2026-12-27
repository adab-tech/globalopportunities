"""End-to-end regression: an opportunity with a passed deadline must
never appear in any public API response, regardless of its is_active
flag — this is the guarantee, not a best-effort filter.
"""

from datetime import date, datetime, timedelta

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, SessionLocal
from app.main import app
from app.models import Opportunity
from app.routes.opportunities import get_stats

client = TestClient(app)

_TEST_URL_PREFIX = "https://example.org/expired-never-shown-"


def _cleanup(db):
    db.query(Opportunity).filter(Opportunity.url.like(f"{_TEST_URL_PREFIX}%")).delete(
        synchronize_session=False
    )
    db.commit()


class TestExpiredNeverShownInListing:
    def setup_method(self):
        self.db = SessionLocal()
        _cleanup(self.db)

    def teardown_method(self):
        _cleanup(self.db)
        self.db.close()

    def test_past_deadline_excluded_even_if_flagged_active(self):
        # Deliberately is_active=True — the query filter must still hide
        # it. This is the "even if the sweep job hasn't run yet" case.
        self.db.add(
            Opportunity(
                title="Expired But Still Flagged Active",
                opportunity_type="grant",
                url=f"{_TEST_URL_PREFIX}past",
                source_name="Test",
                is_active=True,
                deadline_at=date.today() - timedelta(days=1),
            )
        )
        self.db.commit()

        response = client.get("/api/v1/opportunities/", params={"search": "Expired But Still Flagged"})
        assert response.status_code == 200
        titles = [item["title"] for item in response.json()["data"]]
        assert "Expired But Still Flagged Active" not in titles

    def test_future_deadline_is_shown(self):
        self.db.add(
            Opportunity(
                title="Future Deadline Still Open Grant",
                opportunity_type="grant",
                url=f"{_TEST_URL_PREFIX}future",
                source_name="Test",
                is_active=True,
                deadline_at=date.today() + timedelta(days=30),
            )
        )
        self.db.commit()

        response = client.get("/api/v1/opportunities/", params={"search": "Future Deadline Still Open"})
        assert response.status_code == 200
        titles = [item["title"] for item in response.json()["data"]]
        assert "Future Deadline Still Open Grant" in titles

    def test_expired_opportunity_returns_404_by_id(self):
        opp = Opportunity(
            title="Expired Single Lookup",
            opportunity_type="grant",
            url=f"{_TEST_URL_PREFIX}single",
            source_name="Test",
            is_active=True,
            deadline_at=date.today() - timedelta(days=1),
        )
        self.db.add(opp)
        self.db.commit()
        self.db.refresh(opp)

        response = client.get(f"/api/v1/opportunities/{opp.id}")
        assert response.status_code == 404

    def test_expired_excluded_from_stats_total(self):
        before = client.get("/api/v1/opportunities/stats").json()["total"]

        self.db.add(
            Opportunity(
                title="Expired Stats Check",
                opportunity_type="grant",
                url=f"{_TEST_URL_PREFIX}stats",
                source_name="Test",
                is_active=True,
                deadline_at=date.today() - timedelta(days=1),
            )
        )
        self.db.commit()

        after = client.get("/api/v1/opportunities/stats").json()["total"]
        assert after == before  # unchanged — the expired row must not be counted

    def test_stats_freshness_uses_only_public_active_opportunities(self):
        visible_scraped_at = datetime(2099, 1, 1, 12, 0, 0)
        self.db.add_all(
            [
                Opportunity(
                    title="Visible Freshness Listing",
                    opportunity_type="grant",
                    url=f"{_TEST_URL_PREFIX}visible-freshness",
                    source_name="Test",
                    is_active=True,
                    review_status="approved",
                    scraped_at=visible_scraped_at,
                ),
                Opportunity(
                    title="Pending Freshness Listing",
                    opportunity_type="grant",
                    url=f"{_TEST_URL_PREFIX}pending-freshness",
                    source_name="Test",
                    is_active=True,
                    review_status="pending",
                    scraped_at=datetime(2100, 1, 1),
                ),
                Opportunity(
                    title="Inactive Freshness Listing",
                    opportunity_type="grant",
                    url=f"{_TEST_URL_PREFIX}inactive-freshness",
                    source_name="Test",
                    is_active=False,
                    review_status="approved",
                    scraped_at=datetime(2101, 1, 1),
                ),
                Opportunity(
                    title="Expired Freshness Listing",
                    opportunity_type="grant",
                    url=f"{_TEST_URL_PREFIX}expired-freshness",
                    source_name="Test",
                    is_active=True,
                    review_status="approved",
                    deadline_at=date.today() - timedelta(days=1),
                    scraped_at=datetime(2102, 1, 1),
                ),
            ]
        )
        self.db.commit()

        response = client.get("/api/v1/opportunities/stats")

        assert response.status_code == 200
        actual_last_scraped = datetime.fromisoformat(response.json()["last_scraped"])
        assert actual_last_scraped.replace(tzinfo=None) == visible_scraped_at


def test_stats_freshness_is_null_when_no_opportunities_are_visible():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    isolated_session = sessionmaker(bind=engine)()
    try:
        isolated_session.add(
            Opportunity(
                title="Hidden Pending Listing",
                opportunity_type="grant",
                url=f"{_TEST_URL_PREFIX}hidden-only",
                source_name="Test",
                is_active=True,
                review_status="pending",
                scraped_at=datetime(2100, 1, 1),
            )
        )
        isolated_session.commit()
        stats = get_stats(isolated_session)
        assert stats.total == 0
        assert stats.last_scraped is None
    finally:
        isolated_session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()
