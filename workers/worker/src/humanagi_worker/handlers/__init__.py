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

PRODUCT_HANDLERS: tuple[Handler, ...] = ()


def build_registry(test_hooks: bool) -> Registry:
    registry = Registry(PRODUCT_HANDLERS)
    if test_hooks:
        from humanagi_worker.handlers.testing import HANDLERS

        for handler in HANDLERS:
            registry.register(handler)
    return registry


__all__ = ["AuditNone", "Audited", "Handler", "PermanentFailure", "Registry", "build_registry"]
