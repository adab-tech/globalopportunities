from fastapi.testclient import TestClient

from app.config import settings
from app.main import app

client = TestClient(app)


def test_public_stats_include_unclassified_count_and_refresh_configuration():
    response = client.get("/api/v1/opportunities/stats")

    assert response.status_code == 200
    stats = response.json()
    assert "other" in stats
    assert stats["scheduler_enabled"] is settings.ENABLE_SCHEDULER
    assert stats["refresh_interval_hours"] == (
        settings.SCRAPE_INTERVAL_HOURS if settings.ENABLE_SCHEDULER else None
    )
