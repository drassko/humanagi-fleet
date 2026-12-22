"""The handler registry (F-20a Technical Plan §9, ADR-0050).

A queue is registered with `Handler(queue, run, audit)`:

- `queue` names it; a name missing from `QUEUE_NAMES` is refused.
- `run(job)` is the handler. It receives a `JobContext` (see `child.py`).
- `audit` is `Audited(action, target_kind, stages)`, when the result
  transaction must write an audit row with that action, or
  `AuditNone(reason)`, when it is exempt with a fixed reason reviewed with the
  queue. Handlers never pass an exemption themselves.

Duties of every handler:

- **Be idempotent.** A job can run more than once until it completes.
- **Use object keys that depend on the work** (an import, a capture, an
  analyser), never on the attempt.
- **Write every result in the one result transaction** (`job.result_tx`), and
  do not keep it open across slow work. A handler with nothing to write still
  ends with `job.result_tx(lambda q: None)`.
- **Statement timeout.** The login's 30 s applies to every statement. A queue
  that needs longer sets `SET LOCAL statement_timeout` inside its result
  transaction, and says why.
- **Payload changes are additive.** A newer worker must read jobs queued by an
  older `api`, and the other way round. A payload the handler cannot parse
  raises `PermanentFailure("bad_payload")`.
- **Provide a sweep.** For every domain row that waits on a job, the feature
  provides a sweep that closes the row when its job is dead, expired or gone
  (`app.job_state`).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING

from humanagi_db import QUEUE_NAMES, ActionSpec

if TYPE_CHECKING:
    from humanagi_worker.child import JobContext


class PermanentFailure(Exception):  # noqa: N818 - the design's name
    """A failure that retrying cannot fix: the job becomes dead at once."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class Audited:
    """The result transaction must write an audit row with `action`."""

    action: str
    target_kind: str
    stages: tuple[str, ...] = ("done",)

    def actions(self) -> Mapping[str, ActionSpec]:
        return {self.action: ActionSpec(self.target_kind, self.stages)}


@dataclass(frozen=True)
class AuditNone:
    """The result transaction is exempt from the audit check, for a fixed reason."""

    reason: str

    def __post_init__(self) -> None:
        if self.reason.strip() == "":
            raise ValueError("AuditNone needs a reason")


@dataclass(frozen=True)
class Handler:
    queue: str
    run: Callable[[JobContext], None]
    audit: Audited | AuditNone


class Registry:
    """The handlers this worker runs, by queue."""

    def __init__(self, handlers: Iterable[Handler] = ()) -> None:
        self._handlers: dict[str, Handler] = {}
        for handler in handlers:
            self.register(handler)

    def register(self, handler: Handler) -> None:
        if handler.queue not in QUEUE_NAMES:
            raise ValueError(f"Queue {handler.queue} is not in QUEUE_NAMES")
        if handler.queue in self._handlers:
            raise ValueError(f"Queue {handler.queue} is registered twice")
        self._handlers[handler.queue] = handler

    def get(self, queue: str) -> Handler | None:
        return self._handlers.get(queue)

    @property
    def queues(self) -> list[str]:
        return sorted(self._handlers)

    def handlers(self) -> list[Handler]:
        return [self._handlers[q] for q in self.queues]
