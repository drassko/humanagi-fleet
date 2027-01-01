"""Deliveries (F-18a design §2, §5, §8; R12).

An offer names files by role, name, size and SHA-256, signed by the platform.
The shim verifies the signature over the manifest bytes as received, checks
the robot ID, fetches each file it does not already hold with Ingest.Fetch,
checks every size and hash, and only then writes: mission files into the
agent's mission folder, graph files into the shim's graph folder, each under a
temporary name (`.humanagi-tmp-…`, which has no .json suffix, so the inventory
skips it) and then renamed. It writes, renames and deletes only `humanagi-`
files. Each delivery is answered once; a repeated offer gets the same answer.
It keeps the newest N mission files it wrote and the graph files they name.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Protocol

import grpc
from humanagi.robot.v1 import delivery_pb2

from .keys import verify

PREFIX = "humanagi-"
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_FILES = 4
NAME = re.compile(r"^humanagi-[A-Za-z0-9._-]{1,110}\.json$")
V = delivery_pb2


# (delivery ID, SHA-256, size) → the file's bytes; raises on any fetch failure.
Fetcher = Callable[[str, bytes, int], bytes]


class AnswerStore(Protocol):
    def delivery_answer(self, delivery_id: str) -> bytes | None: ...
    def remember_delivery(self, delivery_id: str, answer: bytes) -> None: ...
    def signing_keys(self) -> dict[str, bytes]: ...


@dataclass(frozen=True)
class Folders:
    missions: Path
    graphs: Path
    keep_missions: int = 20


class Rejected(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _reason(name: str) -> delivery_pb2.DeliveryRejectReason.ValueType:
    return V.DeliveryRejectReason.Value(f"DELIVERY_REJECT_REASON_{name}")


class Deliveries:
    def __init__(
        self,
        *,
        robot_id: str,
        store: AnswerStore,
        folders: Folders,
        fetch: Fetcher,
        on_written: Callable[[], None] = lambda: None,
    ) -> None:
        self._robot_id = robot_id
        self._store = store
        self._folders = folders
        self._fetch = fetch
        self._on_written = on_written

    def handle(self, offer: delivery_pb2.DeliveryOffer) -> delivery_pb2.DeliveryAck:
        """Verifies, fetches, writes; returns the answer to send (once per delivery ID)."""
        manifest = delivery_pb2.DeliveryManifest()
        try:
            manifest.ParseFromString(offer.manifest)
        except Exception:  # noqa: BLE001 - any parse failure is a bad offer
            return self._ack("", "BAD_SIGNATURE")
        remembered = self._store.delivery_answer(manifest.delivery_id)
        if remembered is not None:
            return delivery_pb2.DeliveryAck.FromString(remembered)
        problem = verify(self._store.signing_keys(), offer.key_id, offer.manifest, offer.signature)
        if problem is not None:
            return self._remember(self._ack(manifest.delivery_id, problem))
        if manifest.robot_id != self._robot_id:
            return self._remember(self._ack(manifest.delivery_id, "WRONG_ROBOT"))
        try:
            self._deliver(manifest)
        except Rejected as r:
            return self._remember(self._ack(manifest.delivery_id, r.reason))
        ack = delivery_pb2.DeliveryAck(
            delivery_id=manifest.delivery_id, state=V.DELIVERY_STATE_WRITTEN
        )
        self._remember(ack)
        self._on_written()
        return ack

    def _ack(self, delivery_id: str, reason: str) -> delivery_pb2.DeliveryAck:
        return delivery_pb2.DeliveryAck(
            delivery_id=delivery_id, state=V.DELIVERY_STATE_REJECTED, reject_reason=_reason(reason)
        )

    def _remember(self, ack: delivery_pb2.DeliveryAck) -> delivery_pb2.DeliveryAck:
        if ack.delivery_id:
            self._store.remember_delivery(ack.delivery_id, ack.SerializeToString())
        return ack

    def _target(self, f: delivery_pb2.DeliveryFile) -> Path:
        folder = (
            self._folders.missions
            if f.role == V.DELIVERY_FILE_ROLE_MISSION
            else self._folders.graphs
            if f.role == V.DELIVERY_FILE_ROLE_GRAPH
            else None
        )
        if folder is None or not NAME.match(f.name):
            raise Rejected("WRITE_FAILED")
        return folder / f.name

    def _deliver(self, manifest: delivery_pb2.DeliveryManifest) -> None:
        if len(manifest.files) == 0 or len(manifest.files) > MAX_FILES:
            raise Rejected("TOO_LARGE")
        staged: list[tuple[Path, bytes | None]] = []
        for f in manifest.files:
            if f.size > MAX_FILE_BYTES or len(f.sha256) != 32:
                raise Rejected("TOO_LARGE")
            target = self._target(f)
            if _holds(target, f.sha256):
                staged.append((target, None))
                continue
            try:
                fetched = self._fetch(manifest.delivery_id, f.sha256, f.size)
            except Exception:  # noqa: BLE001 - a lost link or a refusal
                raise Rejected("FETCH_FAILED") from None
            if len(fetched) != f.size or hashlib.sha256(fetched).digest() != f.sha256:
                raise Rejected("HASH_MISMATCH")
            staged.append((target, bytes(fetched)))
        # Every file verified: now write (temporary name, then rename).
        for target, content in staged:
            if content is not None:
                _write_atomic(target, content)
        self._clean()

    def _clean(self) -> None:
        """Keeps the newest N mission files the shim wrote, and the graph files they name."""
        missions = sorted(
            (p for p in _ours(self._folders.missions) if p.name.startswith("humanagi-m-")),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        keep = missions[: self._folders.keep_missions]
        for old in missions[self._folders.keep_missions :]:
            _remove(old)
        named = {g for p in keep for g in _graphs_named(p)}
        for graph in _ours(self._folders.graphs):
            if graph.name.startswith("humanagi-g-") and graph.name not in named:
                _remove(graph)


def _holds(path: Path, sha256: bytes) -> bool:
    try:
        return hashlib.sha256(path.read_bytes()).digest() == sha256
    except OSError:
        return False


def _write_atomic(target: Path, data: bytes) -> None:
    tmp = target.parent / f".humanagi-tmp-{secrets.token_hex(8)}"
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tmp.open("wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    except OSError as err:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise Rejected(
            "NO_SPACE" if getattr(err, "errno", None) == 28 else "WRITE_FAILED"
        ) from None


def _ours(folder: Path) -> Iterable[Path]:
    """Only files the shim writes: the `humanagi-` prefix and .json."""
    try:
        return [p for p in folder.iterdir() if p.is_file() and NAME.match(p.name)]
    except OSError:
        return []


def _graphs_named(mission: Path) -> set[str]:
    try:
        data = json.loads(mission.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    out: set[str] = set()
    for step in data.get("mission_steps", []) if isinstance(data, dict) else []:
        if isinstance(step, dict) and step.get("action") == "relocate":
            out.add(Path(str(step.get("graph_file", ""))).name)
    return out


def _remove(path: Path) -> None:
    if not path.name.startswith(PREFIX):
        return
    try:
        path.unlink()
    except OSError:
        pass


def grpc_fetcher(
    address: str, server_name: str, credentials: object, timeout_s: float = 60.0
) -> Fetcher:
    """Ingest.Fetch over the robot's mutual TLS (the same certificate as the link)."""
    from humanagi.robot.v1 import ingest_pb2, ingest_pb2_grpc

    def fetch(delivery_id: str, sha256: bytes, size: int) -> bytes:
        channel = grpc.secure_channel(
            address,
            credentials,
            options=[
                ("grpc.ssl_target_name_override", server_name),
                ("grpc.default_authority", server_name),
            ],
        )
        try:
            stub = ingest_pb2_grpc.IngestStub(channel)
            parts: list[bytes] = []
            stream = stub.Fetch(
                ingest_pb2.FetchRequest(delivery_id=delivery_id, sha256=sha256, from_index=0),
                timeout=timeout_s,
            )
            for expected, chunk in enumerate(stream):
                if chunk.index != expected or hashlib.sha256(chunk.data).digest() != chunk.sha256:
                    raise Rejected("HASH_MISMATCH")
                parts.append(bytes(chunk.data))
                if sum(len(p) for p in parts) > size:
                    raise Rejected("HASH_MISMATCH")
                if chunk.last:
                    break
            return b"".join(parts)
        finally:
            channel.close()

    return fetch
