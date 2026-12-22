"""The worker's entry point: `python -m humanagi_worker` (F-20a Technical Plan §2)."""

from __future__ import annotations

import logging
import signal
import sys
from types import FrameType

from humanagi_db import JobClient, LoopRunner, connect_pool

from humanagi_worker.config import ConfigError, load
from humanagi_worker.handlers import build_registry
from humanagi_worker.logging import create_logger, event
from humanagi_worker.loops import build_loops, tick_logger
from humanagi_worker.storage import ObjectStore
from humanagi_worker.supervisor import SpawnedChild, Supervisor


def main() -> int:
    try:
        config = load()
    except ConfigError as err:
        create_logger("worker").error(
            "configuration_invalid", extra={"fields": {"error": str(err)}}
        )
        return 2
    log = create_logger("worker", level=config.log_level)
    registry = build_registry(config.test_hooks, config.map_sensor_height_m)
    # Two connections: one for claims and extends, one for the loops (§2).
    pool = connect_pool(
        host=config.db_host,
        port=config.db_port,
        dbname=config.db_name,
        user=config.db_user,
        password=config.db_password,
        ca_file=str(config.ca_file),
        size=2,
        application_name="humanagi-worker",
    )
    supervisor = Supervisor(
        JobClient(pool),
        registry.queues,
        lambda job: SpawnedChild(job, config),
        log,
        concurrency=config.concurrency,
        stop_grace_s=config.stop_grace_s,
    )
    # The supervisor's storage client, for loops that delete objects (§7).
    store = ObjectStore.from_config(config)
    loops = LoopRunner(pool, build_loops(log, store), tick_logger(log))

    def on_signal(signum: int, frame: FrameType | None) -> None:
        event(log, "stop_requested", signal=signal.Signals(signum).name)
        supervisor.request_stop()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    event(
        log,
        "started",
        queues=registry.queues,
        concurrency=config.concurrency,
        test_hooks=config.test_hooks,
    )
    supervisor.start()
    loops.start()
    # The signal handler runs on this thread; waiting with a timeout lets it run.
    while not supervisor.wait_for_stop(1.0):
        pass
    supervisor.wait()
    loops.stop()
    pool.close()
    event(log, "stopped", logging.INFO)
    return 0


if __name__ == "__main__":
    sys.exit(main())
