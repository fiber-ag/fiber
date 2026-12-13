"""The `anthropic` provider and route fallbacks. The API is an httpx.MockTransport: no network, no spend."""

from __future__ import annotations

import json

# The anthropic SDK 2.x runs on httpx2, which refuses plain httpx objects.
import httpx2 as httpx
import pytest

from llm_proxy.canon.request import CanonMessage, CanonRequest, ImageBlock, TextBlock
from llm_proxy.canon.response import StopReason
from llm_proxy.canon.stream import StreamError
from llm_proxy.config import ModelEntry, ModelParams, ProviderConfig, ProxyConfig
from llm_proxy.errors import InvalidRequest, ProviderError, ProviderNotLoggedIn, RateLimited
from llm_proxy.providers.anthropic_api import AnthropicProvider, price
from llm_proxy.canon.response import CanonUsage
from llm_proxy.service import AppState, Pipeline

KEY_ENV = "TEST_ANTHROPIC_KEY"


def message(**over) -> dict:
    body = {
        "id": "msg_api_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5-5",
        "content": [{"type": "text", "text": "hello back"}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "stop_details": None,
        "usage": {"input_tokens": 1000, "output_tokens": 200, "cache_read_input_tokens": 0,
                  "cache_creation_input_tokens": 0},
    }
    body.update(over)
    return body


def api_error(status: int, kind: str, text: str) -> httpx.Response:
    return httpx.Response(status, json={"type": "error", "error": {"type": kind, "message": text}})


def provider(handler, monkeypatch, **cfg) -> tuple[AnthropicProvider, list[httpx.Request]]:
    monkeypatch.setenv(KEY_ENV, "sk-ant-api03-test")
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    pcfg = ProviderConfig(type="anthropic", api_key_env=KEY_ENV, max_retries=0, **cfg)
    http = httpx.AsyncClient(transport=httpx.MockTransport(record))
    return AnthropicProvider("api", pcfg, http_client=http), seen


def req(**kw) -> CanonRequest:
    base = dict(
        alias="sonnet", provider="api", model_id="claude-sonnet-5-5", request_id="req_t", max_tokens=8000,
        system=[TextBlock(text="be brief")],
        messages=[CanonMessage(role="user", content=[TextBlock(text="hello")])],
    )
    base.update(kw)
    return CanonRequest(**base)


# --------------------------------------------------------------------- provider


async def test_sends_the_request_with_the_key_and_prices_the_answer(monkeypatch):
    api, seen = provider(lambda r: httpx.Response(200, json=message()), monkeypatch,
                         extra_headers={"anthropic-beta": "server-side-fallback-2026-07-01"})
    resp = await api.complete(req(extra={"fallbacks": "default"}))

    sent = json.loads(seen[0].content)
    assert seen[0].url.path == "/v1/messages"
    assert seen[0].headers["authorization"] == "Bearer sk-ant-api03-test"
    assert seen[0].headers["anthropic-beta"] == "server-side-fallback-2026-07-01"
    assert sent["model"] == "claude-sonnet-5-5"
    assert sent["system"] == [{"type": "text", "text": "be brief"}]
    assert sent["messages"] == [{"role": "user", "content": [{"type": "text", "text": "hello"}]}]
    assert sent["fallbacks"] == "default"  # an alias param the SDK does not model still goes out
    assert "stream" not in sent

    assert resp.text() == "hello back"
    assert resp.provider == "api" and resp.model_id == "claude-sonnet-5-5"
    # 1000 in at $2/M, 200 out at $10/M
    assert resp.usage.reported_cost_usd == pytest.approx(0.004)


async def test_a_schema_call_sends_the_format_and_reads_the_json_text(monkeypatch):
    schema = {"type": "object", "properties": {"n": {"type": "integer"}}, "required": ["n"],
              "additionalProperties": False}
    api, seen = provider(lambda r: httpx.Response(200, json=message(content=[{"type": "text", "text": '{"n": 3}'}])),
                         monkeypatch)
    resp = await api.complete(req(response_format={"type": "json_schema", "schema": schema}))
    assert json.loads(seen[0].content)["output_config"] == {"format": {"type": "json_schema", "schema": schema}}
    assert json.loads(resp.text()) == {"n": 3}


async def test_an_image_goes_out_as_a_base64_block(monkeypatch):
    api, seen = provider(lambda r: httpx.Response(200, json=message()), monkeypatch)
    image = ImageBlock(source_kind="base64", media_type="image/jpeg", data="AAAA")
    await api.complete(req(messages=[CanonMessage(role="user", content=[image, TextBlock(text="who?")])]))
    block = json.loads(seen[0].content)["messages"][0]["content"][0]
    assert block == {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": "AAAA"}}


async def test_thinking_and_unmodelled_blocks_survive_and_the_text_is_still_read(monkeypatch):
    content = [
        {"type": "thinking", "thinking": "", "signature": "sig"},
        {"type": "fallback", "from": {"model": "claude-sonnet-5-5"}, "to": {"model": "claude-sonnet-5"}},
        {"type": "text", "text": "answer"},
    ]
    api, _ = provider(lambda r: httpx.Response(200, json=message(content=content, model="claude-sonnet-5")),
                      monkeypatch)
    resp = await api.complete(req())
    assert [b.type for b in resp.content] == ["thinking", "opaque", "text"]
    assert resp.text() == "answer"
    assert resp.model_id == "claude-sonnet-5"  # what actually served it, priced as such
    assert resp.usage.reported_cost_usd == pytest.approx(0.004)


async def test_a_refusal_keeps_its_details(monkeypatch):
    details = {"type": "refusal", "category": "cyber", "explanation": "no"}
    api, _ = provider(lambda r: httpx.Response(200, json=message(content=[], stop_reason="refusal",
                                                                    stop_details=details)), monkeypatch)
    resp = await api.complete(req())
    assert resp.stop_reason is StopReason.REFUSAL and resp.stop_details == details


@pytest.mark.parametrize("status,kind,text,expected", [
    (401, "authentication_error", "invalid x-api-key", ProviderNotLoggedIn),
    (403, "permission_error", "not allowed", ProviderNotLoggedIn),
    (400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.", ProviderNotLoggedIn),
    (429, "rate_limit_error", "slow down", RateLimited),
    (529, "overloaded_error", "overloaded", RateLimited),
    (500, "api_error", "boom", ProviderError),
])
async def test_rail_failures_are_provider_errors(monkeypatch, status, kind, text, expected):
    api, _ = provider(lambda r: api_error(status, kind, text), monkeypatch)
    with pytest.raises(expected) as caught:
        await api.complete(req())
    assert not isinstance(caught.value, InvalidRequest)


async def test_a_bad_request_is_invalid_not_a_rail_failure(monkeypatch):
    api, _ = provider(lambda r: api_error(400, "invalid_request_error", "messages: field required"), monkeypatch)
    with pytest.raises(InvalidRequest, match="field required"):
        await api.complete(req())


async def test_no_key_fails_at_once_without_a_request(monkeypatch):
    api, seen = provider(lambda r: httpx.Response(200, json=message()), monkeypatch)
    monkeypatch.setenv(KEY_ENV, "")
    with pytest.raises(ProviderNotLoggedIn, match=KEY_ENV):
        await api.complete(req())
    assert seen == []


def test_prices_by_the_longest_model_prefix():
    usage = CanonUsage(input_tokens=1_000_000, output_tokens=0)
    assert price("claude-opus-5-5", usage) == pytest.approx(4.0)
    assert price("claude-opus-5", usage) == pytest.approx(5.0)
    assert price("claude-mystery-9", usage) is None


# -------------------------------------------------------------------- fallbacks


def fallback_state(monkeypatch, handler=None, primary="mock/error_429") -> AppState:
    """`main` runs on `primary` and falls back to `backup` (mock echo)."""
    cfg = ProxyConfig(
        providers={"mock": ProviderConfig(type="mock"),
                   "api": ProviderConfig(type="anthropic", api_key_env=KEY_ENV, max_retries=0)},
        model_list=[
            ModelEntry(model_name="main", params=ModelParams(model=primary), fallbacks=["backup"]),
            ModelEntry(model_name="backup", params=ModelParams(model="mock/echo")),
            ModelEntry(model_name="broken", params=ModelParams(model="mock/error_429")),
            ModelEntry(model_name="all-down", params=ModelParams(model="mock/error_429"), fallbacks=["broken"]),
        ],
    )
    cfg.validate_wiring()
    state = AppState.build(cfg)
    if handler is not None:
        api, _ = provider(handler, monkeypatch)
        state.registry._providers["api"] = api
    return state


def user(text: str = "hi", alias: str = "main") -> CanonRequest:
    return CanonRequest(alias=alias, max_tokens=100,
                        messages=[CanonMessage(role="user", content=[TextBlock(text=text)])])


async def test_a_rail_failure_is_answered_by_the_fallback_and_says_so(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch))
    r = user()
    resp = await pipe.complete(r)
    assert resp.text() == "echo: hi"
    assert resp.alias == "main"
    # The response headers are built from the request: they must name what served it.
    assert (r.provider, r.model_id) == ("mock", "echo")
    assert any("fell back from mock/error_429 to mock/echo" in w for w in resp.warnings)


async def test_no_key_falls_back_to_the_subscription(monkeypatch):
    monkeypatch.delenv(KEY_ENV, raising=False)
    pipe = Pipeline(fallback_state(monkeypatch, primary="api/claude-sonnet-5-5"))
    resp = await pipe.complete(user())
    assert resp.text() == "echo: hi"


async def test_the_api_answering_means_no_fallback(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch, lambda r: httpx.Response(200, json=message()),
                                   primary="api/claude-sonnet-5-5"))
    r = user()
    resp = await pipe.complete(r)
    assert resp.text() == "hello back" and r.provider == "api"
    assert resp.cost_usd == pytest.approx(0.004)


async def test_an_invalid_request_does_not_fall_back(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch, lambda r: api_error(400, "invalid_request_error", "bad field"),
                                   primary="api/claude-sonnet-5-5"))
    with pytest.raises(InvalidRequest, match="bad field"):
        await pipe.complete(user())


async def test_every_rail_down_raises_the_last_failure(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch))
    with pytest.raises(RateLimited):
        await pipe.complete(user(alias="all-down"))


async def test_a_stream_that_fails_before_any_output_falls_back(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch))
    r = user()
    r.stream = True
    events = [ev async for ev in pipe.stream(r)]
    assert not any(isinstance(ev, StreamError) for ev in events)
    assert any(getattr(ev, "text", "") == "echo: hi" for ev in events)


async def test_a_stream_with_every_rail_down_ends_in_the_last_error(monkeypatch):
    pipe = Pipeline(fallback_state(monkeypatch))
    r = user(alias="all-down")
    r.stream = True
    events = [ev async for ev in pipe.stream(r)]
    assert isinstance(events[-1], StreamError) and events[-1].code == "rate_limited"



# ------------------------------------------------------------ structured output


def test_api_schema_moves_the_constraints_the_api_refuses_into_descriptions():
    from llm_proxy.providers.anthropic_api import api_schema

    schema = {
        "type": "object",
        "properties": {
            "confidence": {"type": "number", "minimum": 0, "maximum": 1},
            "count": {"type": "integer", "minimum": 0, "description": "how many"},
            "tags": {"type": "array", "items": {"type": "string", "minLength": 1}, "minItems": 2, "maxItems": 5},
            "one": {"type": "array", "items": {"type": "string"}, "minItems": 1},
            "role": {"type": ["string", "null"]},
            # A property that is named like a keyword is a property, not a constraint.
            "nested": {"type": "object", "properties": {"minimum": {"type": "string"}}},
        },
    }
    out = api_schema(schema)
    props = out["properties"]
    assert props["confidence"] == {"type": "number", "description": "(minimum 0, maximum 1)"}
    assert props["count"] == {"type": "integer", "description": "how many (minimum 0)"}
    assert props["tags"] == {"type": "array", "items": {"type": "string", "minLength": 1}, "minItems": 1,
                             "description": "(maxItems 5, minItems 2)"}
    assert props["one"] == {"type": "array", "items": {"type": "string"}, "minItems": 1}
    assert props["role"] == {"type": ["string", "null"]}
    assert props["nested"]["properties"] == {"minimum": {"type": "string"}}
    assert schema["properties"]["confidence"]["minimum"] == 0  # the caller's schema is not changed


async def test_the_schema_sent_to_the_api_has_no_numeric_bounds(monkeypatch):
    api, seen = provider(lambda r: httpx.Response(200, json=message(content=[{"type": "text", "text": "{}"}])), monkeypatch)
    schema = {"type": "object", "properties": {"c": {"type": "number", "minimum": 0, "maximum": 1}},
              "required": ["c"], "additionalProperties": False}
    await api.complete(req(response_format={"type": "json_schema", "schema": schema}))

    sent = json.loads(seen[0].content)
    assert sent["output_config"]["format"]["type"] == "json_schema"
    assert sent["output_config"]["format"]["schema"]["properties"]["c"] == {"type": "number", "description": "(minimum 0, maximum 1)"}
