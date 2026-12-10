from __future__ import annotations

from typing import Literal, Protocol, get_args

from .caller import Caller

RefusalReason = Literal[
    "approval_required",
    "group_required",
    "egress_denied",
    "upstream_status",
    "upstream_unreachable",
    "response_too_large",
    "timeout",
    "not_ready",
    "no_fixture",
    "invalid_request",
    "not_found",
]
"""The stable reason codes of a refusal. Alex and tests match on the code, never on the message.

- `approval_required`: a change ran without an approval in the caller token.
- `group_required`: the caller is in none of the groups the tool asks for.
- `egress_denied`: ctx.http was asked for a host outside `egress`, or for plain http.
- `upstream_status`: the upstream answered with an error status after the retries.
- `upstream_unreachable`: the upstream could not be reached after the retries.
- `response_too_large`: an upstream response passed the size cap.
- `timeout`: the call ran past the tool's timeout.
- `not_ready`: a required secret or setting is unset or invalid; the message names it.
- `no_fixture`: fixture mode is on and the tool has no fixture.
- `invalid_request`: the arguments are well formed but cannot be served.
- `not_found`: the thing the arguments name does not exist upstream.
"""
REFUSAL_REASONS: tuple[str, ...] = get_args(RefusalReason)

REFUSAL_META_KEY = "ai.f200.alex/refusal"
"""`_meta` key of an error result that is a refusal. Its value is `{"reason": ...}`."""


class ToolRefusal(Exception):
    """A deliberate "no" from a tool: the caller gets an error result with this message and a stable `reason`.

    Anything else a handler raises is a crash: logged with the call id, answered with a generic message that
    carries neither the error text nor the arguments.
    """

    def __init__(self, reason: RefusalReason, message: str) -> None:
        super().__init__(message)
        self.reason: RefusalReason = reason
        self.message = message


class _HasCaller(Protocol):
    @property
    def caller(self) -> Caller: ...


def require_approval(ctx: _HasCaller) -> str:
    """Refuses unless the call ran through an approval in Alex. Use it at the top of a change tool."""
    approval_id = ctx.caller.approval_id
    if not approval_id:
        raise ToolRefusal("approval_required", "this call changes something and needs an approval in Alex")
    return approval_id


def require_group(ctx: _HasCaller, *groups: str) -> str:
    """Refuses unless the caller is in at least one of `groups`. Returns the first matching group."""
    for group in groups:
        if group in ctx.caller.groups:
            return group
    raise ToolRefusal("group_required", f"the caller is in none of the groups {', '.join(sorted(groups))}")
