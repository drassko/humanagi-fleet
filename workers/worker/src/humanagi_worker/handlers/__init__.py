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
    """Every product queue's handler (F-13: map.import and map.grid; F-15a: map.publish and
    map.backfill_keys; F-16: routes.tables)."""
    from humanagi_worker.maps import backfill_keys_job, grid_job, import_job, publish_job
    from humanagi_worker.routes import tables_job

    return (
        import_job.HANDLER,
        grid_job.handler(sensor_height_m=map_sensor_height_m),
        publish_job.HANDLER,
        backfill_keys_job.HANDLER,
        tables_job.HANDLER,
    )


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
