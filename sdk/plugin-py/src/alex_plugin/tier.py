from __future__ import annotations

from typing import Literal, get_args

Tier = Literal["read", "change", "destructive"]
"""What a tool does to the world. The author's claim; Alex still classifies the tool itself.

read: no side effects. change: a change that can be undone. destructive: cannot be undone, or data loss.
"""

TIERS: tuple[str, ...] = get_args(Tier)

_ANNOTATIONS: dict[str, dict[str, bool]] = {
    "read": {"readOnlyHint": True, "destructiveHint": False},
    "change": {"readOnlyHint": False, "destructiveHint": False},
    "destructive": {"readOnlyHint": False, "destructiveHint": True},
}


def is_tier(value: object) -> bool:
    return isinstance(value, str) and value in TIERS


def annotations_for_tier(tier: str) -> dict[str, bool]:
    """MCP tool annotations for a tier. Both hints are always set, so a client never falls back to a default."""
    if not is_tier(tier):
        raise TypeError(f"tier must be one of {', '.join(TIERS)}")
    return dict(_ANNOTATIONS[tier])
