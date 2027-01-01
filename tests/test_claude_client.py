"""The Claude HTTP client: what is sent, what is read back, and how failures surface. Offline."""
import json

import pytest
import requests
import responses

from leg.llm.claude import API_URL, DEFAULT_MODEL, LLMReplyError, complete, complete_json, load_api_key


def reply(text, stop="end_turn", **extra):
    return {"model": "claude-x", "stop_reason": stop, "content": [{"type": "text", "text": text}],
            "usage": {"input_tokens": 12, "output_tokens": 3}} | extra


@responses.activate
def test_request_and_usage(monkeypatch):
    monkeypatch.delenv("LEG_LLM_MODEL", raising=False)
    responses.post(API_URL, json=reply('Sure:\n```json\n{"A": 2, "B": 1}\n```'))
    out, usage = complete("hello", "k-1", max_tokens=50, system="be brief")
    assert out == {"A": 2, "B": 1}
    assert usage == {"model": "claude-x", "input_tokens": 12, "output_tokens": 3, "stop_reason": "end_turn"}
    req = responses.calls[0].request
    assert req.headers["x-api-key"] == "k-1" and req.headers["anthropic-version"]
    assert json.loads(req.body) == {"model": DEFAULT_MODEL, "max_tokens": 50, "system": "be brief",
                                    "messages": [{"role": "user", "content": "hello"}]}


@responses.activate
def test_model_choice(monkeypatch):
    responses.post(API_URL, json=reply("{}"))
    monkeypatch.setenv("LEG_LLM_MODEL", "from-env")
    complete_json("x", "k")
    complete_json("x", "k", model="given")
    assert [json.loads(c.request.body)["model"] for c in responses.calls] == ["from-env", "given"]


@responses.activate
def test_loop_leaves_room_for_thinking(monkeypatch):
    """Seen in a real run: thinking used the whole limit and the reply had no text at all."""
    from leg import loop
    monkeypatch.setattr("leg.llm.claude.load_api_key", lambda *a: "k")
    responses.post(API_URL, json=reply('{"a": 1}'))
    loop.claude_loop_llm()("x")
    assert json.loads(responses.calls[0].request.body)["max_tokens"] == loop.MAX_REPLY_TOKENS >= 10_000


@responses.activate
def test_text_is_joined_and_other_blocks_ignored():
    body = reply("") | {"content": [{"type": "thinking", "thinking": '{"no": 1}'}, {"type": "text", "text": '{"a"'},
                                    {"type": "text", "text": ": 1}"}]}
    responses.post(API_URL, json=body)
    assert complete_json("x", "k") == {"a": 1}


@responses.activate
@pytest.mark.parametrize("text,stop,says", [('{"a": ', "max_tokens", "max_tokens"), ("I can't decide.", "end_turn", "No complete")])
def test_unreadable_answer_keeps_text_and_usage(text, stop, says):
    responses.post(API_URL, json=reply(text, stop))
    with pytest.raises(LLMReplyError, match=says) as e:
        complete("x", "k")
    assert e.value.text == text and e.value.stop_reason == stop and e.value.usage["input_tokens"] == 12


@responses.activate
@pytest.mark.parametrize("status", [401, 429, 529])
def test_http_errors_are_raised_without_the_key(status):
    responses.post(API_URL, json={"error": {"message": "no"}}, status=status)
    with pytest.raises(requests.HTTPError, match=str(status)) as e:
        complete("x", "secret-key")
    assert "secret-key" not in str(e.value)


def test_key_from_environment_or_file(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    env.write_text('# comment\nOTHER=1\nANTHROPIC_API_KEY="from-file"\n')
    monkeypatch.setenv("ANTHROPIC_API_KEY", "from-env")
    assert load_api_key(env) == "from-env"
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    assert load_api_key(env) == "from-file"
    env.write_text("ANTHROPIC_API_KEY=\n")
    assert load_api_key(env) is None and load_api_key(tmp_path / "missing") is None
