from __future__ import annotations

import json
import sys
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any

LogSink = Callable[[str], None]

_RESERVED = frozenset({"ts", "level", "msg"})


def _serializable(value: Any) -> Any:
    if isinstance(value, BaseException):
        return {"name": type(value).__name__, "message": str(value)}
    return value


def _now() -> datetime:
    return datetime.now(UTC)


def stdout_sink(line: str) -> None:
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


class Logger:
    """Writes one JSON object per line. Fields bound at creation (plugin, tool, call_id) are on every line."""

    def __init__(
        self,
        sink: LogSink = stdout_sink,
        bound: Mapping[str, Any] | None = None,
        now: Callable[[], datetime] = _now,
    ) -> None:
        self._sink = sink
        self._bound = dict(bound or {})
        self._now = now

    def _write(self, level: str, msg: str, fields: Mapping[str, Any]) -> None:
        ts = self._now().astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        record: dict[str, Any] = {"ts": ts, "level": level, "msg": msg}
        for key, value in {**fields, **self._bound}.items():
            if key not in _RESERVED and value is not None:
                record[key] = _serializable(value)
        self._sink(json.dumps(record, ensure_ascii=False, default=str))

    def debug(self, msg: str, **fields: Any) -> None:
        self._write("debug", msg, fields)

    def info(self, msg: str, **fields: Any) -> None:
        self._write("info", msg, fields)

    def warn(self, msg: str, **fields: Any) -> None:
        self._write("warn", msg, fields)

    def error(self, msg: str, **fields: Any) -> None:
        self._write("error", msg, fields)

    def bind(self, **fields: Any) -> Logger:
        """A logger with more bound fields. A field bound earlier keeps its value."""
        return Logger(self._sink, {**fields, **self._bound}, self._now)
