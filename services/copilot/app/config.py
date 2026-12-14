import logging
import os
from dataclasses import dataclass, field

log = logging.getLogger("copilot")


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    return int(raw) if raw else default


@dataclass(frozen=True)
class Settings:
    # Shared secret the Node gateway sends in X-Internal-Token. Required: this service has no other auth.
    internal_token: str
    # Base URL of the Node API, used for catalog and order lookups (e.g. http://api.spaceborn.internal:4000).
    api_url: str
    aws_region: str
    # Bedrock can live in another region than the rest of the stack (quota or model availability).
    bedrock_region: str
    # "gemini" (Google's API, needs gemini_api_key) or "bedrock".
    provider: str
    model_id: str
    max_tokens: int
    request_timeout_s: int
    max_tool_rounds: int
    # Kept out of repr so logging the settings never prints it.
    gemini_api_key: str = field(default="", repr=False)


def _provider(gemini_key: str) -> str:
    provider = (os.environ.get("COPILOT_PROVIDER") or "bedrock").strip().lower()
    if provider not in ("bedrock", "gemini"):
        raise RuntimeError("COPILOT_PROVIDER must be bedrock or gemini")
    if provider == "gemini" and not gemini_key:
        # Start anyway: the gateway answers from catalog search while the model is unavailable.
        log.warning("COPILOT_PROVIDER is gemini but no Gemini key is stored; using Bedrock")
        return "bedrock"
    return provider


def load_settings() -> Settings:
    token = os.environ.get("COPILOT_TOKEN", "")
    if len(token) < 24:
        raise RuntimeError("COPILOT_TOKEN must be set to a secret of at least 24 characters")
    aws_region = os.environ.get("AWS_REGION", "ap-south-1")
    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if gemini_key == "REPLACE_ME":
        gemini_key = ""
    provider = _provider(gemini_key)
    if provider == "gemini":
        model_id = os.environ.get("GEMINI_CHAT_MODEL") or "gemini-3.5-flash-lite"
    else:
        model_id = os.environ.get("BEDROCK_CHAT_MODEL") or "global.amazon.nova-2-lite-v1:0"
    return Settings(
        internal_token=token,
        api_url=os.environ.get("CATALOG_API_URL", "http://localhost:4000").rstrip("/"),
        aws_region=aws_region,
        bedrock_region=os.environ.get("BEDROCK_REGION") or aws_region,
        provider=provider,
        model_id=model_id,
        gemini_api_key=gemini_key,
        max_tokens=_int("COPILOT_MAX_TOKENS", 900),
        request_timeout_s=_int("COPILOT_TIMEOUT_SECONDS", 40),
        max_tool_rounds=_int("COPILOT_MAX_TOOL_ROUNDS", 4),
    )
