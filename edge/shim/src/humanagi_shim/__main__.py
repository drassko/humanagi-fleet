"""`python -m humanagi_shim run`: the shim service (F-41)."""

from __future__ import annotations

import logging
import signal
import sys
import threading
import time

from . import __version__
from .clock import ClockEstimator
from .config import ConfigError, load
from .core import Core
from .events import EventBuffer
from .health import CHECK_S, DiskWatch
from .identity import IdentityError, identity_from_file
from .inventory import Inventory
from .link import Link
from .logs import EventLog, create_logger
from .loopback import serve
from .store import Store, mono_ms, read_boot_id


def uptime_ms() -> int:
    try:
        with open("/proc/uptime", encoding="ascii") as f:
            return int(float(f.read().split()[0]) * 1000)
    except OSError:
        return int(time.monotonic() * 1000)


def run() -> int:
    logger = create_logger()
    try:
        config = load()
        identity = identity_from_file(config.robot_cert_dir / "cert.pem")
    except (ConfigError, IdentityError, OSError) as err:
        print(f"humanagi-shim: {err}", file=sys.stderr)
        return 2
    logger.setLevel(config.log_level)
    log = EventLog(logger, identity.robot_id)
    boot_id = read_boot_id(config.boot_id)
    store = Store(config.state_db, boot_id)
    inventory = Inventory(config.missions_dir)
    clock = ClockEstimator(lambda: float(mono_ms()))
    events = EventBuffer(store, mono_ms, uptime_ms)
    core = Core(
        robot_id=identity.robot_id,
        store=store,
        inventory=inventory,
        clock=clock,
        events=events,
        log=log,
        mono=lambda: float(mono_ms()),
    )
    core.start_up()
    log.event("shim.started", version=__version__, boot_id=boot_id)
    server = serve(core, store, log, config.loopback_cert_dir, config.loopback_addr)
    link = Link(
        core,
        identity,
        address=config.robot_link_addr,
        server_name=config.robot_link_server_name,
        cert_dir=config.robot_cert_dir,
        model_code=config.robot_model_code,
        shim_version=__version__,
        agent_version=lambda: core.agent_version,
        log=log,
        mono=lambda: float(mono_ms()),
        hooks_file=config.hooks_file,
    )
    stopping = threading.Event()
    disk = DiskWatch(
        config.queue_dir,
        config.disk_floor_bytes,
        lambda free, pending: log.event(
            "shim.disk_low", level=logging.WARNING, free_bytes=free, pending_bytes=pending
        ),
        time.monotonic,
    )

    def watch_disk() -> None:
        while not stopping.is_set():
            disk.check()
            stopping.wait(CHECK_S)

    def on_signal(_signum: int, _frame: object) -> None:
        stopping.set()
        link.stop()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    threading.Thread(target=watch_disk, daemon=True, name="disk").start()
    link_thread = threading.Thread(target=link.run, daemon=True, name="link")
    link_thread.start()
    while not stopping.is_set():
        stopping.wait(0.5)
    log.event("shim.stopping")
    # A quick stop: the agent retries within about 1 s, and a restart should be
    # back by then (Technical Plan §11, timing).
    server.stop(grace=0.1).wait()
    link_thread.join(timeout=1)
    store.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args != ["run"]:
        print("usage: python -m humanagi_shim run", file=sys.stderr)
        return 2
    return run()


if __name__ == "__main__":
    sys.exit(main())
