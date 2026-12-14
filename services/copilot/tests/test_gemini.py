"""The Gemini provider against a local stand-in for Google's API: tool call, tool result, answer."""

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from langchain_aws import ChatBedrockConverse

from app.config import load_settings
from app.main import app, make_model

from .conftest import PRODUCT
from .test_chat import BODY, TOKEN, events

KEY = "gemini-test-key-0123456789"
SIGNATURE = base64.b64encode(b"opaque-thought-signature").decode()


def turn(*parts: dict, last: bool = True) -> dict:
    chunk: dict = {"candidates": [{"index": 0, "content": {"role": "model", "parts": list(parts)}}]}
    if last:
        chunk["candidates"][0]["finishReason"] = "STOP"
        chunk["usageMetadata"] = {"promptTokenCount": 10, "candidatesTokenCount": 5, "totalTokenCount": 15}
    return chunk


@pytest.fixture
def gemini(monkeypatch):
    replies = [
        [turn({"functionCall": {"name": "search_catalog", "args": {"query": "oled", "max_price": 250}}, "thoughtSignature": SIGNATURE})],
        [turn({"text": "The **OLED** is "}, last=False), turn({"text": "Rs 219."})],
    ]
    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append({"path": self.path, "key": self.headers.get("x-goog-api-key"), "body": body})
            payload = "".join(f"data: {json.dumps(c)}\r\n\r\n" for c in replies[len(seen) - 1]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("COPILOT_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", KEY)
    monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    yield seen
    server.shutdown()
    server.server_close()


def test_answers_with_tools_through_gemini(gemini):
    with respx.mock as mock:
        mock.get("http://api.test/v1/catalog/products").mock(return_value=httpx.Response(200, json={"products": [PRODUCT]}))
        with TestClient(app) as client:
            assert client.get("/health").json()["model"] == "gemini-3.5-flash-lite"
            res = client.post("/v1/chat", json=BODY, headers={"X-Internal-Token": TOKEN})
    evs = events(res)
    assert evs[-1]["type"] == "done", evs
    assert "".join(e["text"] for e in evs if e["type"] == "token") == "The **OLED** is Rs 219."
    assert evs[-1]["meta"]["toolCalls"] == ["search_catalog"]
    assert evs[-1]["meta"]["usage"] == {"input": 20, "output": 10}

    assert len(gemini) == 2
    assert "gemini-3.5-flash-lite:streamGenerateContent" in gemini[0]["path"]
    # The key travels in a header, never in the URL, where proxies would log it.
    assert all(r["key"] == KEY and KEY not in r["path"] for r in gemini)
    tools = [f["name"] for t in gemini[0]["body"]["tools"] for f in t["functionDeclarations"]]
    assert "search_catalog" in tools
    # Gemini 3 refuses a tool result whose call comes back without its thought signature.
    parts = [p for c in gemini[1]["body"]["contents"] for p in c["parts"]]
    call = next(p for p in parts if "functionCall" in p)
    assert base64.urlsafe_b64decode(call["thoughtSignature"].replace("+", "-").replace("/", "_")) == b"opaque-thought-signature"
    assert any("functionResponse" in p for p in parts)


@pytest.mark.parametrize("key", ["", "REPLACE_ME"])
def test_gemini_without_a_key_uses_bedrock(monkeypatch, key):
    monkeypatch.setenv("COPILOT_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", key)
    settings = load_settings()
    assert settings.provider == "bedrock" and "nova" in settings.model_id
    assert isinstance(make_model(settings), ChatBedrockConverse)


def test_bedrock_stays_selectable_with_a_key_stored(monkeypatch):
    monkeypatch.setenv("COPILOT_PROVIDER", "bedrock")
    monkeypatch.setenv("GEMINI_API_KEY", KEY)
    settings = load_settings()
    assert settings.provider == "bedrock"
    assert KEY not in repr(settings)


def test_rejects_an_unknown_provider(monkeypatch):
    monkeypatch.setenv("COPILOT_PROVIDER", "other")
    with pytest.raises(RuntimeError):
        load_settings()
