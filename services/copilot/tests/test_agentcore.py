"""The copilot inside Amazon Bedrock AgentCore Runtime: its routes, and secrets read per session."""

from typing import Any

import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage

from app import config, main
from app.main import app

from .conftest import ScriptedModel
from .test_chat import BODY, TOKEN, events

SECRETS = {"arn:token": "secret-token-0123456789abcdef", "arn:gemini": "stored-gemini-key"}


class FakeSecrets:
    def __init__(self) -> None:
        self.read: list[str] = []

    def get_secret_value(self, SecretId: str) -> dict[str, Any]:
        self.read.append(SecretId)
        return {"SecretString": SECRETS[SecretId]}


@pytest.fixture
def secrets(monkeypatch: pytest.MonkeyPatch) -> FakeSecrets:
    fake = FakeSecrets()
    monkeypatch.delenv("COPILOT_TOKEN")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("COPILOT_HOST", "agentcore")
    monkeypatch.setenv("COPILOT_PROVIDER", "gemini")
    monkeypatch.setenv("COPILOT_TOKEN_SECRET_ID", "arn:token")
    monkeypatch.setenv("GEMINI_API_KEY_SECRET_ID", "arn:gemini")
    monkeypatch.setattr(config.boto3, "client", lambda *a, **k: fake)
    return fake


def test_nothing_secret_is_loaded_before_the_first_request(secrets: FakeSecrets, monkeypatch: pytest.MonkeyPatch):
    reseeded: list[bool] = []
    monkeypatch.setattr(main, "reseed", lambda: reseeded.append(True))
    monkeypatch.setattr(main, "make_model", lambda s: ScriptedModel(replies=[AIMessage(content=f"Hi from {s.provider}")]))
    with TestClient(app) as client:
        assert client.get("/ping").json() == {"status": "Healthy"}
        assert secrets.read == [] and client.app.state.settings is None

        first = client.post("/invocations", json=BODY)
        assert first.status_code == 200 and first.headers["content-type"].startswith("text/event-stream")
        assert "".join(e["text"] for e in events(first) if e["type"] == "token") == "Hi from gemini"
        assert client.app.state.settings.gemini_api_key == "stored-gemini-key"

        assert client.post("/invocations", json=BODY).status_code == 200
    assert secrets.read == ["arn:token", "arn:gemini"]
    assert reseeded == [True]


def test_the_token_route_is_closed_on_agentcore(secrets: FakeSecrets):
    with TestClient(app) as client:
        assert client.post("/v1/chat", json=BODY, headers={"X-Internal-Token": TOKEN}).status_code == 404


def test_invocations_does_not_exist_elsewhere():
    with TestClient(app) as client:
        assert client.post("/invocations", json=BODY).status_code == 404
        assert client.post("/invocations", json=BODY, headers={"X-Internal-Token": TOKEN}).status_code == 404


def test_reseed_changes_the_random_state():
    main.random.seed(1)
    same = main.random.random()
    main.random.seed(1)
    main.reseed()
    assert main.random.random() != same
