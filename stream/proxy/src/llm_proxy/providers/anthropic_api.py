"""The Claude Messages API, paid by an API key — the `anthropic` adapter.

The canonical IR is Anthropic-shaped, so the request is `anthropic_out.build_request`
and the response is the same block parser the inbound edge uses. What this module
adds is the error mapping, which decides whether a route's fallback runs:

  * no key, 401, 403 and an exhausted credit balance are `ProviderNotLoggedIn`:
    waiting fixes none of them, and the fallback (the subscription) still can;
  * 429 and 529 are `RateLimited`, 5xx and connection failures `ProviderError`;
  * any other 400 is `InvalidRequest`: the request is wrong, and the same request
    on another rail would only hide the bug.

`BlockingOnly`: every caller of the box's proxy is blocking, and a stream is
synthesised for anyone who asks.
"""

from __future__ import annotations

from typing import Any

import anthropic

from ..canon.request import CanonRequest
from ..canon.response import CanonResponse, CanonUsage, StopReason
from ..config import ProviderConfig
from ..errors import InvalidRequest, ProviderError, ProviderNotLoggedIn, ProviderTimeout, RateLimited
from ..wire import anthropic_out
from ..wire.anthropic_in import _block
from .base import BlockingOnly
from .retry import ConcurrencyGate

# The keyword arguments `messages.create` takes. Everything else the request
# carries (an alias's extra params, say) goes in `extra_body`, so an SDK that
# predates a field still sends it.
_KNOWN = frozenset({
    "model", "messages", "max_tokens", "system", "tools", "tool_choice",
    "stop_sequences", "thinking", "output_config", "metadata", "cache_control",
})

# USD per million tokens: input, output, 5-minute cache write, cache read. Keyed by
# model id prefix, so a dated or suffixed id still prices. A model missing here is
# billed all the same; the call just reports no cost.
PRICES: dict[str, tuple[float, float, float, float]] = {
    "claude-opus-5-5": (4.0, 20.0, 5.0, 0.20),
    "claude-sonnet-5-5": (2.0, 10.0, 2.5, 0.10),
    "claude-haiku-5-5": (0.10, 0.50, 0.125, 0.01),
    # Where a server-side refusal fallback can land.
    "claude-opus-5": (5.0, 25.0, 6.25, 0.50),
    "claude-opus-4-8": (5.0, 25.0, 6.25, 0.50),
    "claude-sonnet-5": (2.0, 10.0, 2.5, 0.20),
}

_STOP = {s.value: s for s in StopReason}


def price(model_id: str, usage: CanonUsage) -> float | None:
    # Longest prefix first: "claude-opus-5-5" must not price as "claude-opus-5".
    for prefix in sorted(PRICES, key=len, reverse=True):
        if model_id.startswith(prefix):
            i, o, w, r = PRICES[prefix]
            return (
                usage.input_tokens * i
                + usage.output_tokens * o
                + usage.cache_creation_input_tokens * w
                + usage.cache_read_input_tokens * r
            ) / 1_000_000
    return None


# Constraints the API's structured output refuses with a 400 (measured on the box,
# 2026-12-14): bounds on a number or an integer, maxItems, and minItems above 1.
# String lengths and type unions pass. The CLI rail took them all, so callers
# send them; here they move into the description, where the model still reads
# them, and the caller's own validation still enforces them.
_NUMERIC_BOUNDS = ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf")


def api_schema(node: Any) -> Any:
    """A JSON Schema the API accepts: `node` with its unsupported constraints moved into descriptions."""
    if isinstance(node, list):
        return [api_schema(item) for item in node]
    if not isinstance(node, dict):
        return node
    out = {key: api_schema(value) for key, value in node.items()}
    moved: list[str] = []
    for key in _NUMERIC_BOUNDS:
        if key in out and not isinstance(out[key], (dict, list)):
            moved.append(f"{key} {out.pop(key)}")
    if "maxItems" in out:
        moved.append(f"maxItems {out.pop('maxItems')}")
    if isinstance(out.get("minItems"), int) and out["minItems"] > 1:
        moved.append(f"minItems {out['minItems']}")
        out["minItems"] = 1
    if moved:
        note = f"({', '.join(moved)})"
        out["description"] = f"{out['description']} {note}" if out.get("description") else note
    return out


def request_kwargs(req: CanonRequest) -> dict[str, Any]:
    body = anthropic_out.build_request(req)
    body.pop("stream", None)
    fmt = (body.get("output_config") or {}).get("format")
    if isinstance(fmt, dict) and isinstance(fmt.get("schema"), dict):
        body["output_config"] = {**body["output_config"], "format": {**fmt, "schema": api_schema(fmt["schema"])}}
    kwargs = {k: v for k, v in body.items() if k in _KNOWN}
    extra = {k: v for k, v in body.items() if k not in _KNOWN}
    if extra:
        kwargs["extra_body"] = extra
    return kwargs


def to_response(raw: dict[str, Any], provider: str, req: CanonRequest) -> CanonResponse:
    u = raw.get("usage") or {}
    usage = CanonUsage(
        input_tokens=u.get("input_tokens") or 0,
        output_tokens=u.get("output_tokens") or 0,
        cache_read_input_tokens=u.get("cache_read_input_tokens") or 0,
        cache_creation_input_tokens=u.get("cache_creation_input_tokens") or 0,
    )
    model_id = raw.get("model") or req.model_id
    usage.reported_cost_usd = price(model_id, usage)
    stop = _STOP.get(raw.get("stop_reason") or "end_turn", StopReason.END_TURN)
    return CanonResponse(
        id=raw.get("id") or req.request_id,
        provider=provider,
        model_id=model_id,
        alias=req.alias,
        content=[_block(b) for b in raw.get("content") or []],
        stop_reason=stop,
        stop_sequence=raw.get("stop_sequence"),
        stop_details=raw.get("stop_details") if stop is StopReason.REFUSAL else None,
        usage=usage,
    )


def _message(err: anthropic.APIStatusError) -> str:
    body = err.body if isinstance(err.body, dict) else {}
    inner = body.get("error") if isinstance(body.get("error"), dict) else {}
    return str(inner.get("message") or err.message)


class AnthropicProvider(BlockingOnly):
    type = "anthropic"

    def __init__(self, name: str, cfg: ProviderConfig, http_client: Any = None) -> None:
        super().__init__(name, cfg)
        self.gate = ConcurrencyGate(cfg.max_concurrency)
        self._http_client = http_client  # tests hand in an httpx.MockTransport client
        self._client: anthropic.AsyncAnthropic | None = None

    def _env(self) -> str:
        return self.cfg.api_key_env or "ANTHROPIC_API_KEY"

    def client(self) -> anthropic.AsyncAnthropic:
        if self._client is None:
            key = self.cfg.api_key() if self.cfg.api_key_env else None
            if not key:
                raise ProviderNotLoggedIn(
                    f"provider '{self.name}' has no API key: {self._env()} is unset or empty",
                    provider=self.name,
                )
            self._client = anthropic.AsyncAnthropic(
                api_key=key,
                base_url=self.cfg.base_url or None,
                timeout=float(self.cfg.timeout_s),
                max_retries=self.cfg.max_retries,
                default_headers=self.cfg.extra_headers or None,
                http_client=self._http_client,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.close()
            self._client = None

    def _error(self, err: Exception) -> Exception:
        if isinstance(err, anthropic.APITimeoutError):
            return ProviderTimeout(f"{self.name}: the API did not answer in time", provider=self.name)
        if isinstance(err, anthropic.APIConnectionError):
            return ProviderError(f"{self.name}: cannot reach the API: {err}", provider=self.name)
        if not isinstance(err, anthropic.APIStatusError):
            return ProviderError(f"{self.name}: {err}", provider=self.name)
        status, message = err.status_code, _message(err)
        if status in (401, 403):
            return ProviderNotLoggedIn(
                f"{self.name}: the API refused the key in {self._env()} ({status}): {message}",
                provider=self.name, upstream_status=status,
            )
        if status == 400 and "credit balance" in message.lower():
            return ProviderNotLoggedIn(
                f"{self.name}: the API account is out of credit: {message}",
                provider=self.name, upstream_status=status,
            )
        if status in (429, 529):
            return RateLimited(f"{self.name}: {message}", provider=self.name, upstream_status=status)
        if 400 <= status < 500:
            return InvalidRequest(
                f"{self.name} rejected the request ({status}): {message}",
                detail={"upstream_status": status},
            )
        return ProviderError(f"{self.name} returned {status}: {message}", provider=self.name, upstream_status=status)

    async def complete(self, req: CanonRequest) -> CanonResponse:
        kwargs = request_kwargs(req)
        client = self.client()
        async with self.gate.semaphore():
            try:
                # The raw JSON, not the typed Message: a block type this SDK does not
                # model (a refusal fallback's `fallback` block) must survive as it is.
                raw = await client.messages.with_raw_response.create(**kwargs)
            except anthropic.AnthropicError as err:
                raise self._error(err) from err
        return to_response(raw.http_response.json(), self.name, req)
