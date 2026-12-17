"""The event buffer (F-41, Technical Plan §6; R9).

Mirrors packages/robot-sim/src/events.ts, with the events kept in the store
so they survive a restart. Events have no acknowledgement: an event is marked
sent with the wall-clock time it was written, and events sent in the last
30 s are marked unsent again when the link drops and at every start-up.
"""

from __future__ import annotations

import uuid
from typing import Callable

from humanagi.robot.v1 import events_pb2

from .store import Store

RETENTION_MS = 24 * 3600 * 1000
REPLAY_WINDOW_MS = 30_000
# The namespace of event IDs: a fixed UUID (Technical Plan §6).
EVENT_NAMESPACE = uuid.UUID("5d0a3b1e-41f0-4c6e-9a51-7e0c2f3a8b41")
# The agent clamps a journalled status's age to 7 days (status_journal.py).
AGENT_AGE_CLAMP_MS = 7 * 24 * 3600 * 1000


def event_id(robot_id: str, event_type: int, status_timestamp: int, error_id: str = "") -> str:
    """Stable across a repeat of the same status, distinct for distinct changes."""
    name = f"{robot_id}|{event_type}|{status_timestamp}|{error_id}"
    return str(uuid.uuid5(EVENT_NAMESPACE, name))


class EventBuffer:
    def __init__(self, store: Store, mono: Callable[[], int], uptime_ms: Callable[[], int]) -> None:
        self._store = store
        self._mono = mono
        self._uptime_ms = uptime_ms

    def start_up(self) -> None:
        """A killed process ran no drop handler: re-offer what it sent last."""
        self._store.unmark_recent(REPLAY_WINDOW_MS)

    def add(self, event: events_pb2.Event, status_age_ms: int) -> bool:
        """Stores an event derived from a status that was `status_age_ms` old.

        Returns False when the event is already stored (the agent sent the
        same entry twice). A status from before the robot's last boot is
        stored as from a previous boot.
        """
        previous_boot = status_age_ms >= AGENT_AGE_CLAMP_MS or status_age_ms > self._uptime_ms()
        body = event_pb_without_age(event)
        mono = self._mono() - (0 if previous_boot else status_age_ms)
        added = self._store.add_event(event.event_id, body.SerializeToString(), mono)
        if added and previous_boot:
            # A boot ID that is not the current one: sent with age 0.
            self._store.mark_previous_boot(event.event_id)
        return added

    def mark_sent(self, event_id_: str) -> None:
        self._store.mark_sent(event_id_)

    def link_dropped(self) -> None:
        self._store.unmark_recent(REPLAY_WINDOW_MS)

    def pending(self) -> list[tuple[str, events_pb2.Event]]:
        """Unsent events within 24 h, oldest first, in their wire form."""
        out: list[tuple[str, events_pb2.Event]] = []
        for stored in self._store.unsent_events(RETENTION_MS):
            event = events_pb2.Event.FromString(stored.body)
            previous = stored.boot_id != self._store.boot_id
            event.from_previous_boot = previous
            event.age_ms = 0 if previous else max(0, self._mono() - stored.mono_ms)
            out.append((stored.event_id, event))
        return out


def event_pb_without_age(event: events_pb2.Event) -> events_pb2.Event:
    body = events_pb2.Event()
    body.CopyFrom(event)
    body.ClearField("age_ms")
    body.ClearField("from_previous_boot")
    return body
