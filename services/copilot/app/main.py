import asyncio
import hmac
import json
import logging
import os
import random
import ssl
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from botocore.config import Config as BotoConfig
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from langchain_aws import ChatBedrockConverse
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessageChunk
from langchain_google_genai import ChatGoogleGenerativeAI

from .catalog_client import CatalogClient
from .config import Settings, load_settings, on_agentcore
from .graph import build_graph, build_messages
from .guardrails import check_cart
from .prompts import SYSTEM_PROMPT, context_block
from .schemas import ChatRequest
from .stream_filter import ThinkingFilter
from .tools import RequestContext, build_tools

logging.basicConfig(level=logging.INFO, format='{"level":"%(levelname)s","logger":"%(name)s","msg":"%(message)s"}')
log = logging.getLogger("copilot")


# Gemini counts its hidden reasoning against the output limit, so it gets room on top of the answer.
GEMINI_THINKING_TOKENS = 1024


def make_model(settings: Settings) -> BaseChatModel:
    if settings.provider == "gemini":
        # Temperature stays at the model's default, as Google advises for Gemini 3.
        return ChatGoogleGenerativeAI(
            model=settings.model_id,
            api_key=settings.gemini_api_key,
            max_tokens=settings.max_tokens + GEMINI_THINKING_TOKENS,
            thinking_level="low",
            timeout=30,
            max_retries=2,
        )
    return ChatBedrockConverse(
        model_id=settings.model_id,
        region_name=settings.bedrock_region,
        temperature=0.2,
        max_tokens=settings.max_tokens,
        config=BotoConfig(connect_timeout=5, read_timeout=30, retries={"max_attempts": 2, "mode": "adaptive"}),
    )


async def open_clients(app: FastAPI) -> None:
    """Reads the settings and secrets and creates the API and model clients, once per process."""
    async with app.state.opening:
        if app.state.settings is not None:
            return
        settings = await asyncio.to_thread(load_settings)
        app.state.catalog = CatalogClient(settings.api_url, internal_token=settings.internal_token)
        app.state.model = make_model(settings)
        app.state.settings = settings
        log.info("copilot ready provider=%s model=%s api=%s", settings.provider, settings.model_id, settings.api_url)


def reseed() -> None:
    """Fresh randomness for a process restored from a snapshot.

    Every AgentCore session starts from the same memory image, random generators included, so without
    this two sessions could derive the same TLS keys.
    """
    ssl.RAND_add(os.urandom(48), 48)
    random.seed()


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.settings = None
    app.state.catalog = None
    app.state.opening = asyncio.Lock()
    # AgentCore snapshots the process once /ping answers and restores that for each session. Secrets
    # and connections wait for the session's first request, so none of them end up in the snapshot.
    if not on_agentcore():
        await open_clients(app)
    try:
        yield
    finally:
        if app.state.catalog is not None:
            await app.state.catalog.aclose()


app = FastAPI(title="Spaceborn Copilot", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health(request: Request) -> dict[str, Any]:
    return {"ok": True, "model": request.app.state.settings.model_id}


@app.get("/ping")
async def ping() -> dict[str, str]:
    """AgentCore's health check."""
    return {"status": "Healthy"}


def _text(chunk: AIMessageChunk) -> str:
    content = chunk.content
    if isinstance(content, str):
        return content
    parts = []
    for block in content or []:
        if isinstance(block, str):
            parts.append(block)
        elif isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text", "")))
    return "".join(parts)


def _sse(event: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n".encode()


async def stream_chat(req: ChatRequest, settings: Settings, catalog: CatalogClient, model: BaseChatModel) -> AsyncIterator[bytes]:
    queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
    started = time.monotonic()

    async def emit(event: dict[str, Any]) -> None:
        await queue.put(event)

    ctx = RequestContext(chat=req.context, catalog=catalog, emit=emit, message=req.message)
    findings = check_cart(req.context.cart)
    graph = build_graph(model, build_tools(ctx), settings.max_tool_rounds)
    system = f"{SYSTEM_PROMPT}\n\n{context_block(req.context, findings)}"
    messages = build_messages(system, req.history, req.message)

    async def run() -> None:
        usage = {"input": 0, "output": 0}
        emitted = False
        separator = False
        current_id: str | None = None
        filt = ThinkingFilter()
        try:
            async with asyncio.timeout(settings.request_timeout_s):
                async for chunk, meta in graph.astream(
                    {"messages": messages},
                    {"recursion_limit": 2 * settings.max_tool_rounds + 6},
                    stream_mode="messages",
                ):
                    if meta.get("langgraph_node") != "agent" or not isinstance(chunk, AIMessageChunk):
                        continue
                    if chunk.usage_metadata:
                        usage["input"] += chunk.usage_metadata.get("input_tokens", 0)
                        usage["output"] += chunk.usage_metadata.get("output_tokens", 0)
                    if chunk.id and chunk.id != current_id:
                        # A new model turn: anything left unclosed in the previous one is dropped.
                        filt.flush()
                        filt = ThinkingFilter()
                        current_id = chunk.id
                        separator = emitted
                    text = filt.feed(_text(chunk))
                    if text:
                        await emit({"type": "token", "text": ("\n\n" if separator else "") + text})
                        emitted = True
                        separator = False
            tail = filt.flush()
            if tail:
                await emit({"type": "token", "text": ("\n\n" if separator else "") + tail})
                emitted = True
            await emit({
                "type": "done",
                "meta": {
                    "model": settings.model_id,
                    "answered": emitted,
                    "toolCalls": ctx.tool_calls,
                    "zeroResultQueries": ctx.zero_result_queries,
                    "productsShown": ctx.product_names,
                    "findings": [f.rule for f in findings],
                    "usage": usage,
                    "latencyMs": int((time.monotonic() - started) * 1000),
                },
            })
        except TimeoutError:
            log.warning("chat timed out after %ss", settings.request_timeout_s)
            await emit({"type": "error", "code": "timeout", "answered": emitted})
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("chat failed")
            await emit({"type": "error", "code": "model_error", "answered": emitted})
        finally:
            await queue.put(None)

    task = asyncio.create_task(run())
    try:
        while (event := await queue.get()) is not None:
            yield _sse(event)
    finally:
        # The gateway hung up (customer closed the drawer): stop paying for tokens nobody reads.
        task.cancel()


def _stream(req: ChatRequest, app: FastAPI) -> StreamingResponse:
    return StreamingResponse(
        stream_chat(req, app.state.settings, app.state.catalog, app.state.model),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@app.post("/v1/chat")
async def chat(req: ChatRequest, request: Request, x_internal_token: str = Header(default="")):
    settings: Settings | None = request.app.state.settings
    if settings is None:
        raise HTTPException(status_code=404, detail="not found")
    if not hmac.compare_digest(x_internal_token.encode(), settings.internal_token.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")
    return _stream(req, request.app)


@app.post("/invocations")
async def invocations(req: ChatRequest, request: Request):
    """The same chat, called through AgentCore's InvokeAgentRuntime.

    AgentCore lets in only callers whose IAM role may invoke this runtime, and the container has no
    other way in. Anywhere else this route has no authentication, so it does not exist there.
    """
    if not on_agentcore():
        raise HTTPException(status_code=404, detail="not found")
    if request.app.state.settings is None:
        reseed()
        await open_clients(request.app)
    return _stream(req, request.app)
