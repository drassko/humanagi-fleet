# Synthetic test data (CLAUDE.md §5.2): made-up robot IDs, keys and secrets.
"""One robot for the shim's tests: the fake nav, the agent and the shim (F-41, target 23).

Starts the fake nav stack, the agent's real code (tests/fixtures/edge-comms-agent)
and the shim as subprocesses, all with this interpreter. Takes one JSON object
per line on stdin and answers {"ok": true} or {"ok": false, "error": "..."}
on stdout. Prints {"event": "ready"} each time the shim logs link.connected.

    {"op": "start", "link_port": <int>, "certs": "<robot-sim .certs folder>",
     "missions": {"<name>": "<content>", ...}, "signing_key": "<base64 raw key>"}
                                      (F-18a: the key is seeded before the shim starts;
                                      Ingest.Fetch is served on link_port)
    {"op": "restart"}                 the shim restarts with a new boot ID
    {"op": "close"}                   cut the agent's channel to the shim
    {"op": "edit", "name": "...", "content": "..."}
    {"op": "withhold_hello"} / {"op": "second_stream"}   test hooks (Technical Plan §4)
    {"op": "stop"}

Usage: python robot.py [work-dir]
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import IO, Any

HERE = Path(__file__).resolve().parent
SHIM = HERE.parents[1]
AGENT = SHIM / "tests" / "fixtures" / "edge-comms-agent"
SCENARIO_ROBOT_ID = "00000000-0000-4000-8000-0000000000b1"
SERVER_NAME = "robot-link"
_out_lock = threading.Lock()


def say(obj: dict[str, Any]) -> None:
    with _out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_listening(port: int, timeout: float = 15.0) -> None:
    """Waits until something listens on 127.0.0.1:port."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.05)
    raise TimeoutError(f"nothing listens on port {port}")


class Relay:
    """A TCP relay for the agent's channel to the shim; `cut()` drops its connections."""

    def __init__(self, target_port: int, first_record: Path | None = None) -> None:
        self.port = free_port()
        self._target = target_port
        # The first bytes the shim sends on the first connection: its TLS
        # ServerHello, which test_tls13 reads (Technical Plan §11).
        self._first_record = first_record
        self._conns: list[socket.socket] = []
        self._lock = threading.Lock()
        self._server = socket.socket()
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", self.port))
        self._server.listen()
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while True:
            try:
                client, _ = self._server.accept()
            except OSError:
                return
            try:
                upstream = socket.create_connection(("127.0.0.1", self._target))
            except OSError:
                client.close()
                continue
            with self._lock:
                self._conns += [client, upstream]
            threading.Thread(target=self._pipe, args=(client, upstream), daemon=True).start()
            threading.Thread(target=self._pipe, args=(upstream, client, True), daemon=True).start()

    def _pipe(self, src: socket.socket, dst: socket.socket, from_shim: bool = False) -> None:
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                if from_shim and self._first_record is not None and not self._first_record.exists():
                    self._first_record.write_bytes(data)
                dst.sendall(data)
        except OSError:
            pass
        finally:
            for s in (src, dst):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def cut(self) -> None:
        with self._lock:
            conns, self._conns = self._conns, []
        for s in conns:
            try:
                s.shutdown(socket.SHUT_RDWR)
                s.close()
            except OSError:
                pass

    def close(self) -> None:
        self.cut()
        self._server.close()


class Robot:
    def __init__(self, work: Path) -> None:
        self.work = work
        self.missions = work / "missions"
        self.queue = work / "queue"
        self.state = work / "state"
        self.loopback = work / "loopback"
        self.robot_certs = work / "robot"
        self.hooks = work / "hooks.jsonl"
        self.nav_port = free_port()
        self.shim_port = free_port()
        self.procs: dict[str, subprocess.Popen[str]] = {}
        self.relay: Relay | None = None
        self.link_port = 0

    # --- start ------------------------------------------------------------------

    def start(
        self, link_port: int, certs: Path, missions: dict[str, str], signing_key: str | None = None
    ) -> None:
        sys.path.insert(0, str(SHIM / "src"))
        from humanagi_shim.loopback import make_loopback_certs

        for d in (self.missions, self.queue, self.state, self.robot_certs):
            d.mkdir(parents=True, exist_ok=True)
        for name, content in missions.items():
            (self.missions / name).write_text(content)
        make_loopback_certs(self.loopback)
        robot = certs / "robots" / SCENARIO_ROBOT_ID
        shutil.copy(robot / "cert.pem", self.robot_certs / "cert.pem")
        shutil.copy(robot / "key.pem", self.robot_certs / "key.pem")
        shutil.copy(certs / "root.pem", self.robot_certs / "root.pem")
        self.hooks.touch()
        self.link_port = link_port
        (self.work / "ports").write_text(f"{self.shim_port}\n")
        self._start_nav()
        if signing_key is not None:
            subprocess.run(
                [sys.executable, "-m", "humanagi_shim", "seed-key", signing_key],
                env=self.shim_env(),
                cwd=str(SHIM),
                check=True,
                capture_output=True,
            )
        self._start_shim()
        wait_listening(self.shim_port)
        self.relay = Relay(self.shim_port, self.work / "first_server_record.bin")
        self._start_agent()

    def _spawn(
        self, name: str, args: list[str], env: dict[str, str], cwd: Path, watch: bool = False
    ) -> subprocess.Popen[str]:
        log = (self.work / f"{name}.log").open("a")
        proc = subprocess.Popen(
            args,
            cwd=str(cwd),
            env=env,
            text=True,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE if watch else log,
            stderr=log,
        )
        self.procs[name] = proc
        if watch:
            threading.Thread(target=self._watch, args=(proc.stdout, log), daemon=True).start()
        return proc

    def _watch(self, stream: IO[str] | None, log: IO[str]) -> None:
        assert stream is not None
        for line in stream:
            log.write(line)
            log.flush()
            if '"link.connected"' in line:
                say({"event": "ready"})

    def _start_nav(self) -> None:
        self._spawn(
            "fake_nav",
            [sys.executable, str(HERE / "fake_nav.py"), str(self.nav_port)],
            dict(os.environ),
            HERE,
        )
        wait_listening(self.nav_port)

    def shim_env(self) -> dict[str, str]:
        env = dict(os.environ)
        env.update(
            HUMANAGI_SHIM_CONFIG=str(self.work / "none.env"),
            ROBOT_LINK_ADDR=f"127.0.0.1:{self.link_port}",
            ROBOT_LINK_SERVER_NAME=SERVER_NAME,
            ROBOT_CERT_DIR=str(self.robot_certs),
            ROBOT_MODEL_CODE="A2-W",
            LOOPBACK_ADDR=f"127.0.0.1:{self.shim_port}",
            LOOPBACK_CERT_DIR=str(self.loopback),
            MISSIONS_DIR=str(self.missions),
            QUEUE_DIR=str(self.queue),
            STATE_DB=str(self.state / "state.db"),
            # F-18a: FakeLink's server also answers Ingest.Fetch.
            INGEST_ADDR=f"127.0.0.1:{self.link_port}",
            GRAPHS_DIR=str(self.work / "graphs"),
            MAP_REGISTRY=str(self.work / "maps.json"),
            HUMANAGI_SHIM_HOOKS_FILE=str(self.hooks),
            HUMANAGI_SHIM_BOOT_ID=str(uuid.uuid4()),
            PYTHONPATH=str(SHIM / "src"),
        )
        return env

    def _start_shim(self) -> None:
        self._spawn(
            "shim",
            [sys.executable, "-m", "humanagi_shim", "run"],
            self.shim_env(),
            SHIM,
            watch=True,
        )

    def _start_agent(self) -> None:
        assert self.relay is not None
        secret_file = self.work / "robot_secret"
        if not secret_file.exists():
            secret_file.write_text(secrets.token_hex(20))
        env = dict(os.environ)
        env.update(
            ROBOT_ID="HGI-TEST",
            ROBOT_API_KEY="test",
            GATEWAY_API_KEY="test",
            ROBOT_SECRET_FILE=str(secret_file),
            API_GATEWAY_ADDR=f"127.0.0.1:{self.relay.port}",
            TLS_CA_CERT=str(self.loopback / "loopback-ca.pem"),
            NAV_GRPC_ADDR=f"127.0.0.1:{self.nav_port}",
            UPLOAD_QUEUE_DIR=str(self.queue),
            MISSIONS_DIR=str(self.missions),
            SYNC_MISSIONS_DIR=str(self.missions),
            SYNC_POSES_DIR=str(self.work / "poses"),
            INGEST_GRPC_ADDR=f"127.0.0.1:{free_port()}",
            LOG_LEVEL="INFO",
        )
        self._spawn("agent", [sys.executable, "main.py"], env, AGENT)

    # --- operations ---------------------------------------------------------------

    def restart(self) -> None:
        shim = self.procs["shim"]
        shim.send_signal(signal.SIGTERM)
        try:
            shim.wait(10)
        except subprocess.TimeoutExpired:
            shim.kill()
            shim.wait()
        self._start_shim()

    def close(self) -> None:
        assert self.relay is not None
        self.relay.cut()

    def edit(self, name: str, content: str) -> None:
        (self.missions / name).write_text(content)

    def hook(self, op: str) -> None:
        with self.hooks.open("a") as f:
            f.write(json.dumps({"op": op}) + "\n")

    def stop(self) -> None:
        for name in ("agent", "shim", "fake_nav"):
            proc = self.procs.get(name)
            if proc is None or proc.poll() is not None:
                continue
            proc.send_signal(signal.SIGTERM)
        deadline = time.monotonic() + 10
        for proc in self.procs.values():
            try:
                proc.wait(max(0.1, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                proc.kill()
        if self.relay is not None:
            self.relay.close()


def main() -> int:
    work = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(tempfile.mkdtemp(prefix="shim-"))
    work.mkdir(parents=True, exist_ok=True)
    robot = Robot(work)
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
            op = msg.get("op")
            if op == "start":
                robot.start(
                    int(msg["link_port"]),
                    Path(msg["certs"]),
                    msg.get("missions", {}),
                    msg.get("signing_key"),
                )
            elif op == "restart":
                robot.restart()
            elif op == "close":
                robot.close()
            elif op == "edit":
                robot.edit(msg["name"], msg["content"])
            elif op in ("withhold_hello", "second_stream"):
                robot.hook(op)
            elif op == "stop":
                robot.stop()
                say({"ok": True})
                return 0
            else:
                raise ValueError(f"unknown op {op!r}")
            say({"ok": True})
        except Exception as err:  # noqa: BLE001 (report every failure to the driver)
            say({"ok": False, "error": f"{type(err).__name__}: {err}"})
    robot.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
