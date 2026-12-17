"""The clock estimate by round trip (packages/proto/README.md, "Time").

Mirrors packages/robot-sim/src/clock.ts. The shim never compares the
platform's wall-clock time with its own: it probes, keeps the accepted sample
with the smallest round trip from the last 5 minutes, and judges a command's
age in the command's favour by half the round trip.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

ACCEPT_HALF_RTT_MS = 10_000
WINDOW_MS = 5 * 60_000
FAST_PROBE_MS = 1_000
FAST_PROBE_TRIES = 20
SLOW_PROBE_MS = 5_000
STEADY_PROBE_MS = 30_000


@dataclass(frozen=True)
class Sample:
    rtt_ms: float
    offset_ms: float
    received_at: float


class ClockEstimator:
    def __init__(self, now: Callable[[], float]) -> None:
        """`now` is the shim's monotonic clock in milliseconds."""
        self._now = now
        self._samples: list[Sample] = []
        self._tries_without_sample = 0
        self._accepted = False

    def probe(self) -> int:
        """Records a probe being sent; returns its t0."""
        self._tries_without_sample += 1
        return round(self._now())

    def next_probe_delay_ms(self) -> int:
        """1 s for 20 tries, then 5 s until a sample is accepted, then 30 s."""
        if self.current() is not None:
            return STEADY_PROBE_MS
        if self._tries_without_sample < FAST_PROBE_TRIES:
            return FAST_PROBE_MS
        return SLOW_PROBE_MS

    def on_sample(self, t0: int, platform_ms: float) -> bool:
        """Takes a ClockSample; returns whether it is accepted."""
        t1 = self._now()
        rtt = t1 - t0
        if rtt < 0 or rtt / 2 >= ACCEPT_HALF_RTT_MS:
            return False
        self._samples.append(Sample(rtt, platform_ms - (t0 + t1) / 2, t1))
        self._accepted = True
        self._tries_without_sample = 0
        return True

    def current(self) -> Sample | None:
        since = self._now() - WINDOW_MS
        self._samples = [s for s in self._samples if s.received_at >= since]
        best: Sample | None = None
        for s in self._samples:
            if best is None or s.rtt_ms < best.rtt_ms:
                best = s
        return best

    def age_ms(self, received_at: float, issued_at_ms: float) -> float | None:
        """A command's age, or None when there is no estimate (CLOCK_UNKNOWN)."""
        s = self.current()
        if s is None:
            self.mark_unknown()
            return None
        return received_at + s.offset_ms - issued_at_ms - s.rtt_ms / 2

    def platform_now_ms(self) -> float | None:
        """The platform's current time by the estimate, or None."""
        s = self.current()
        return None if s is None else self._now() + s.offset_ms

    def mark_unknown(self) -> None:
        """After a CLOCK_UNKNOWN the shim probes every 1 s again."""
        if self._accepted:
            self._accepted = False
            self._tries_without_sample = 0

    def reset(self) -> None:
        """Estimates are discarded on reconnect."""
        self._samples = []
        self._tries_without_sample = 0
        self._accepted = False
