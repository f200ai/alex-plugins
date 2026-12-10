from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, datetime

from pydantic import BaseModel


class VerdictItem(BaseModel):
    """One item that did not pass, or whose state is not known, with the reason."""

    id: str
    reason: str


class VerdictCounts(BaseModel):
    passed: int
    failed: int
    unknown: int
    total: int


class Verdict(BaseModel):
    """A computed verdict. Use it as a tool's output model, or as a field of one."""

    subject: str
    ok: bool
    """True only when nothing failed and nothing is unknown."""
    counts: VerdictCounts
    passed: list[str]
    failed: list[VerdictItem]
    unknown: list[VerdictItem]


def verdict(
    subject: str, passed: Sequence[str], failed: Sequence[VerdictItem], unknown: Sequence[VerdictItem]
) -> Verdict:
    """`ok` from the partitions, the counts, and every partition sorted by id.

    `subject` says what the verdict is about, for example `orders of store 12`. `unknown` holds items whose
    state could not be read; they count as not ok.
    """
    passed_sorted = sorted(passed)
    failed_sorted = sorted(failed, key=lambda item: item.id)
    unknown_sorted = sorted(unknown, key=lambda item: item.id)
    return Verdict(
        subject=subject,
        ok=not failed_sorted and not unknown_sorted,
        counts=VerdictCounts(
            passed=len(passed_sorted),
            failed=len(failed_sorted),
            unknown=len(unknown_sorted),
            total=len(passed_sorted) + len(failed_sorted) + len(unknown_sorted),
        ),
        passed=passed_sorted,
        failed=failed_sorted,
        unknown=unknown_sorted,
    )


class Envelope(BaseModel):
    """The fields every result carries so its reader never guesses them. Subclass it for a tool's output."""

    subject: str
    source: str
    observed_at: str
    age_seconds: int
    complete: bool


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(
    subject: str, source: str, *, complete: bool, observed_at: datetime | None = None, now: datetime | None = None
) -> Envelope:
    """Subject, source, age and completeness of a result.

    `source` is where the data came from, for example the upstream host; `fixture` in fixture mode.
    `observed_at` is when the source observed the data, now when left out. `complete` is False when the
    result is partial, for example when a pagination cap was hit.
    """
    current = now or datetime.now(UTC)
    observed = observed_at or current
    return Envelope(
        subject=subject,
        source=source,
        observed_at=_iso(observed),
        age_seconds=max(0, math.floor((current - observed).total_seconds())),
        complete=complete,
    )
