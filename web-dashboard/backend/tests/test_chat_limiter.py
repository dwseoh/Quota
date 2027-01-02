import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from mongomock_motor import AsyncMongoMockClient
from pymongo.errors import ServerSelectionTimeoutError

from app.config import Settings, settings
from app.main import app
from app.routers import chat
from app.services import chat_limiter

SCOPE = {"users": 10, "trafficLevel": 1, "dataVolumeGB": 1, "regions": 1, "availability": 99.9}
ARCHITECTURE = {"nodes": [], "edges": [], "scope": SCOPE}


class FakeGemini:
    def generate_response(self, **kwargs):
        return "hi"


class FakeRag:
    def retrieve_context(self, message):
        return ""


@pytest.fixture
def collection(monkeypatch):
    collection = AsyncMongoMockClient()["test"]["chat_visitors"]
    monkeypatch.setattr(chat_limiter, "get_chat_visitors_collection", lambda: collection)
    monkeypatch.setattr(chat_limiter, "_index_created", False)
    monkeypatch.setattr(settings, "chat_limit_per_hour", 2)
    monkeypatch.setattr(chat, "get_gemini_service", FakeGemini)
    monkeypatch.setattr(chat, "get_rag_service", FakeRag)
    return collection


def send(forwarded="1.1.1.1"):
    body = {"message": "hello", "architecture_json": ARCHITECTURE}
    return TestClient(app).post("/api/chat", json=body, headers={"x-forwarded-for": forwarded}).status_code


def implement(forwarded="1.1.1.1"):
    body = {"implementation_request": "add redis", "session_id": "s", "architecture_json": ARCHITECTURE}
    return TestClient(app).post("/api/chat/implement", json=body, headers={"x-forwarded-for": forwarded}).status_code


def test_blocks_requests_over_the_limit(collection):
    assert [send(), send(), send(), send()] == [200, 200, 429, 429]


def test_both_endpoints_share_one_limit(collection):
    assert [send(), implement(), implement(), send()] == [200, 200, 429, 429]


def test_each_visitor_has_their_own_limit(collection):
    assert [send("1.1.1.1") for _ in range(3)] == [200, 200, 429]
    assert send("2.2.2.2") == 200


def test_forged_addresses_do_not_reset_the_limit(collection):
    assert [send(f"9.9.9.{n}, 1.1.1.1") for n in range(3)] == [200, 200, 429]


def test_ipv6_addresses_on_one_connection_share_a_limit(collection):
    assert [send(f"2001:db8::{n}") for n in range(1, 4)] == [200, 200, 429]


def test_ipv4_addresses_written_as_ipv6_stay_separate(collection):
    assert [send("::ffff:1.1.1.1"), send("1.1.1.1"), send("1.1.1.1")] == [200, 200, 429]
    assert send("::ffff:2.2.2.2") == 200


def test_requests_older_than_an_hour_do_not_count(collection):
    now = datetime.now(timezone.utc)
    times = [now - timedelta(minutes=61), now - timedelta(minutes=59)]
    asyncio.run(collection.insert_one({"_id": "1.1.1.1", "at": now, "times": times}))
    assert [send(), send()] == [200, 429]


def test_chat_is_refused_when_the_database_is_down(collection, monkeypatch):
    async def fail(*args, **kwargs):
        raise ServerSelectionTimeoutError()

    monkeypatch.setattr(chat_limiter, "count_request", fail)
    assert send() == 503


def test_limit_comes_from_the_environment(monkeypatch):
    assert Settings().chat_limit_per_hour == 20
    monkeypatch.setenv("CHAT_LIMIT_PER_HOUR", "5")
    assert Settings().chat_limit_per_hour == 5
