"""Minimal Claude API client (plain HTTP, no SDK). Key comes from .env or the environment."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

import requests

API_URL = "https://api.anthropic.com/v1/messages"
DEFAULT_MODEL = "claude-sonnet-5-5"


class LLMReplyError(ValueError):
    """The reply had no complete JSON object. Keeps the raw text and why the model stopped."""

    def __init__(self, msg: str, text: str, stop_reason: str | None, usage: dict):
        super().__init__(msg)
        self.text, self.stop_reason, self.usage = text, stop_reason, usage


def parse_json(text: str):
    """The first complete JSON object in the text, or None."""
    dec = json.JSONDecoder()
    for m in re.finditer(r"\{", text):
        try:
            return dec.raw_decode(text, m.start())[0]
        except json.JSONDecodeError:
            continue
    return None


def load_api_key(env_file: Path | str = ".env") -> str | None:
    """ANTHROPIC_API_KEY from the environment, else from a .env file. Empty -> None."""
    key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    if not key and Path(env_file).exists():
        for line in Path(env_file).read_text().splitlines():
            if line.strip().startswith("ANTHROPIC_API_KEY="):
                key = line.split("=", 1)[1].strip().strip('"').strip("'")
    return key or None


def complete_json(prompt: str, api_key: str, model: str | None = None, max_tokens: int = 1024) -> dict:
    """Send one user message, return the first JSON object in the reply."""
    return complete(prompt, api_key, model, max_tokens)[0]


def complete(prompt: str, api_key: str, model: str | None = None, max_tokens: int = 1024,
             system: str | None = None) -> tuple[dict, dict]:
    """Like complete_json, also returns usage: {model, input_tokens, output_tokens}."""
    body = {"model": model or os.environ.get("LEG_LLM_MODEL", DEFAULT_MODEL), "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": prompt}]}
    if system:
        body["system"] = system
    r = requests.post(
        API_URL,
        headers={"x-api-key": api_key, "anthropic-version": "2023-06-01", "content-type": "application/json"},
        json=body,
        timeout=180,
    )
    r.raise_for_status()
    data = r.json()
    text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
    u = data.get("usage", {})
    usage = {"model": data.get("model", body["model"]), "input_tokens": u.get("input_tokens", 0),
             "output_tokens": u.get("output_tokens", 0), "stop_reason": data.get("stop_reason")}
    obj = parse_json(text)
    if not isinstance(obj, dict):
        why = " (cut off: the answer reached max_tokens)" if data.get("stop_reason") == "max_tokens" else ""
        raise LLMReplyError(f"No complete JSON object in the reply{why}: {text[:200]!r}", text,
                            data.get("stop_reason"), usage)
    return obj, usage
