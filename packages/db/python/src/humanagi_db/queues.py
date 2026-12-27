"""The closed list of job queue names (F-20a, ADR-0050).

The TypeScript list in `packages/shared/src/jobs/queues.ts` is the source; the
contract test (`tests/test_contract.py`) fails when this copy differs from the
generated `queues.json`.
"""

from __future__ import annotations

from typing import Literal, get_args

QueueName = Literal[
    "map.backfill_keys",
    "map.grid",
    "map.import",
    "map.publish",
    "plan.route",
    "routes.tables",
    "test.echo",
    "test.fail",
    "test.slow",
    "test.spin",
]

QUEUE_NAMES: tuple[QueueName, ...] = get_args(QueueName)
