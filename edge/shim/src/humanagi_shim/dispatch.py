"""The shim's F-18a side of the link (design §8): what Hello adds, the map
registry, and offers, handled off the receive thread so the link never waits
on a fetch."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable

from humanagi.robot.v1 import delivery_pb2, hello_pb2

from .delivery import Deliveries
from .logs import EventLog
from .registry import read_registry, registry_mtime


class DispatchSide:
    def __init__(
        self,
        *,
        deliveries: Deliveries,
        keys: Callable[[], dict[str, bytes]],
        registry_path: Path,
        log: EventLog,
    ) -> None:
        self._deliveries = deliveries
        self._keys = keys
        self._registry_path = registry_path
        self._log = log
        self._registry_seen: float | None = None
        self._busy: set[str] = set()
        self._lock = threading.Lock()

    def features(self) -> list[hello_pb2.Feature.ValueType]:
        """Hello field 7: the delivery feature."""
        return [hello_pb2.FEATURE_DELIVERY_V1]

    def key_ids(self) -> list[str]:
        """Hello field 8: the signing keys held."""
        return sorted(self._keys())[:2]

    def registry(self) -> delivery_pb2.MapRegistry | None:
        """The registry to send after the inventory (R2); None when unreadable."""
        self._registry_seen = registry_mtime(self._registry_path)
        return read_registry(self._registry_path)

    def registry_if_changed(self) -> delivery_pb2.MapRegistry | None:
        seen = registry_mtime(self._registry_path)
        if seen == self._registry_seen:
            return None
        self._registry_seen = seen
        return read_registry(self._registry_path)

    def on_offer(
        self, offer: delivery_pb2.DeliveryOffer, send: Callable[[delivery_pb2.DeliveryAck], None]
    ) -> None:
        """Handles one offer on its own thread; a repeated offer in progress is ignored."""
        key = offer.SerializeToString()
        digest = str(hash(key))
        with self._lock:
            if digest in self._busy:
                return
            self._busy.add(digest)

        def work() -> None:
            try:
                try:
                    ack = self._deliveries.handle(offer)
                except Exception as err:  # noqa: BLE001 (the platform re-offers; never a silent thread death)
                    self._log.event(
                        "shim.error", logging.WARNING, where="delivery", error=type(err).__name__
                    )
                    return
                self._log.event(
                    "delivery.answered",
                    delivery_id=ack.delivery_id,
                    state=delivery_pb2.DeliveryState.Name(ack.state),
                    reason=delivery_pb2.DeliveryRejectReason.Name(ack.reject_reason),
                )
                send(ack)
            finally:
                with self._lock:
                    self._busy.discard(digest)

        threading.Thread(target=work, daemon=True, name="delivery").start()
