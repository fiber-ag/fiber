"""Application state and the one request pipeline the endpoints share.

Order of operations:

    route -> capabilities -> provider -> cost
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from typing import AsyncIterator

from .canon.request import CanonRequest
from .canon.response import CanonResponse
from .canon.stream import CanonEvent
from .capabilities import Capabilities
from .canon.stream import StreamError
from .config import ProxyConfig
from .errors import InvalidRequest, ProviderError
from .providers.registry import Registry
from .routing import Router

log = logging.getLogger("llm_proxy")

# A stream that fails before its first event with one of these codes failed for the
# request, not the rail: the same request elsewhere would fail the same way.
_REQUEST_FAULTS = {"invalid_request", "unsupported_feature"}


@dataclass
class AppState:
    config: ProxyConfig
    router: Router
    registry: Registry
    capabilities: Capabilities

    @classmethod
    def build(cls, config: ProxyConfig) -> "AppState":
        return cls(
            config=config,
            router=Router.from_config(config),
            registry=Registry.from_config(config),
            capabilities=Capabilities.from_config(config),
        )

    async def aclose(self) -> None:
        await self.registry.aclose()


def new_request_id() -> str:
    return f"req_{uuid.uuid4().hex[:24]}"


def _price(resp: CanonResponse) -> None:
    """A provider-reported figure is the only cost we know.

    The anthropic provider prices its usage, and that money is spent. claudecli
    reports a counterfactual figure: what the call would have cost via the API; no
    money leaves the account. Ollama and the mock report nothing and cost nothing.
    """
    resp.cost_usd = float(resp.usage.reported_cost_usd or 0.0)


class Pipeline:
    def __init__(self, state: AppState) -> None:
        self.state = state

    def prepare(self, req: CanonRequest) -> CanonRequest:
        """Bind the route and make the request legal for its model.

        Idempotent: the streaming endpoint calls this early so the response headers
        can name the resolved provider, and `stream()` calls it again defensively.
        Running capability normalisation twice would duplicate every warning.
        """
        if req.provider:
            return req
        if not req.request_id:
            req.request_id = new_request_id()
        self.state.router.apply(req)
        self.state.capabilities.normalize(req, self.state.config.on_unsupported_param)
        return req

    def _fallback(self, req: CanonRequest, alias: str) -> CanonRequest:
        """The same request, routed and normalised afresh for `alias`."""
        alt = req.model_copy(deep=True, update={"alias": alias, "provider": "", "model_id": "", "warnings": []})
        return self.prepare(alt)

    def _fell_back(self, req: CanonRequest, alt: CanonRequest, why: str) -> None:
        """Make `req` say what served it: the response headers are built from it."""
        note = f"fell back from {req.route()} to {alt.route()} ({why})"
        log.warning("%s %s", req.request_id, note)
        req.provider, req.model_id = alt.provider, alt.model_id
        req.warnings.extend(alt.warnings)
        req.warnings.append(note[:300])

    async def _complete_on(self, req: CanonRequest) -> CanonResponse:
        provider = self.state.registry.get(req.provider)
        return await provider.complete(req)

    async def complete(self, req: CanonRequest) -> CanonResponse:
        """Run the call on its route, then on each of the alias's fallbacks in turn.

        A fallback runs only for a failure of the rail (no login, no credit, rate
        limit, outage, timeout). A request the provider calls invalid fails as it
        is: the next rail would hide the bug, or fail the same way. When every rail
        fails, the caller sees the last failure: the one nearest to what it would
        have got with no fallback configured.
        """
        self.prepare(req)
        try:
            resp = await self._complete_on(req)
        except InvalidRequest:
            raise
        except ProviderError as first:
            fallbacks = self.state.router.resolve(req.alias).fallbacks
            if not fallbacks:
                raise
            last: ProviderError = first
            for alias in fallbacks:
                alt = self._fallback(req, alias)
                try:
                    resp = await self._complete_on(alt)
                except InvalidRequest:
                    raise
                except ProviderError as err:
                    log.warning("%s fallback %s failed too: %s", req.request_id, alias, err.message)
                    last = err
                    continue
                self._fell_back(req, alt, first.message)
                break
            else:
                raise last
        resp.alias = req.alias
        resp.warnings = list(req.warnings)
        if not resp.id:
            resp.id = req.request_id
        _price(resp)
        return resp

    async def stream(self, req: CanonRequest) -> AsyncIterator[CanonEvent]:
        """Stream on the route; a failure before the first event tries the fallbacks.

        Once an event has gone out there is no switching rails: the caller already
        holds part of one answer. The response headers, sent before the body, name
        the primary route even when a fallback answered; the warning is logged.
        """
        self.prepare(req)
        candidates = [req] + [
            self._fallback(req, alias) for alias in self.state.router.resolve(req.alias).fallbacks
        ]
        failure: StreamError | None = None
        for i, attempt in enumerate(candidates):
            provider = self.state.registry.get(attempt.provider)
            events = provider.stream(attempt)
            first = await anext(events, None)
            last_try = i == len(candidates) - 1
            if isinstance(first, StreamError) and not last_try and first.code not in _REQUEST_FAULTS:
                log.warning(
                    "%s stream on %s failed before any output: %s", req.request_id, attempt.route(), first.message
                )
                failure = first
                await events.aclose()
                continue
            if i > 0 and failure is not None:
                self._fell_back(req, attempt, failure.message)
            if first is not None:
                yield first
            async for event in events:
                yield event
            return
