"""The worker's handlers (F-20a Technical Plan §9).

Features add their handlers here. The test queues are registered only when
WORKER_TEST_HOOKS=1, which only the dev override sets.
"""

from __future__ import annotations

from humanagi_worker.handlers.registry import (
    Audited,
    AuditNone,
    Handler,
    PermanentFailure,
    Registry,
)


def product_handlers(map_sensor_height_m: float | None = None) -> tuple[Handler, ...]:
    """Every product queue's handler (F-13: map.import and map.grid)."""
    from humanagi_worker.maps import grid_job, import_job

    return (import_job.HANDLER, grid_job.handler(sensor_height_m=map_sensor_height_m))


def build_registry(test_hooks: bool, map_sensor_height_m: float | None = None) -> Registry:
    registry = Registry(product_handlers(map_sensor_height_m))
    if test_hooks:
        from humanagi_worker.handlers.testing import HANDLERS

        for handler in HANDLERS:
            registry.register(handler)
    return registry


__all__ = [
    "AuditNone",
    "Audited",
    "Handler",
    "PermanentFailure",
    "Registry",
    "build_registry",
    "product_handlers",
]
