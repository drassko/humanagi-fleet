"""F-18a deliveries in the shim (design §8, R12). Synthetic IDs and bytes; the
signed offer fixture is packages/proto/fixtures/synthetic/delivery-offer.bin,
signed in TypeScript with the synthetic test key."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from humanagi.robot.v1 import delivery_pb2

from humanagi_shim.delivery import Deliveries, Folders
from humanagi_shim.keys import key_id_of, verify
from humanagi_shim.registry import read_registry

FIXTURES = Path(__file__).resolve().parents[4] / "packages" / "proto" / "fixtures" / "synthetic"
TEST_PUBLIC = bytes.fromhex("2152f8d19b791d24453242e15f2eab6cb7cffa7b6a5ed30097960e069881db12")
ROBOT = "0b8e7d6c-5a4f-4e3d-8c2b-1a0f9e8d7c6b"
DELIVERY = "7c6b5a49-3827-4615-8a04-f3e2d1c0b9a8"
V = delivery_pb2


class MemStore:
    def __init__(self, keys: dict[str, bytes]) -> None:
        self.keys = keys
        self.answers: dict[str, bytes] = {}

    def delivery_answer(self, delivery_id: str) -> bytes | None:
        return self.answers.get(delivery_id)

    def remember_delivery(self, delivery_id: str, answer: bytes) -> None:
        self.answers.setdefault(delivery_id, answer)

    def signing_keys(self) -> dict[str, bytes]:
        return self.keys


def test_the_typescript_signed_fixture_verifies_over_the_received_bytes() -> None:
    offer = delivery_pb2.DeliveryOffer.FromString((FIXTURES / "delivery-offer.bin").read_bytes())
    keys = {key_id_of(TEST_PUBLIC): TEST_PUBLIC}
    assert offer.key_id == key_id_of(TEST_PUBLIC) == "3097e2dee2cb4a34"
    assert verify(keys, offer.key_id, offer.manifest, offer.signature) is None
    flipped = bytes([offer.manifest[0] ^ 1]) + offer.manifest[1:]
    assert verify(keys, offer.key_id, flipped, offer.signature) == "BAD_SIGNATURE"
    assert verify({}, offer.key_id, offer.manifest, offer.signature) == "UNKNOWN_KEY"


def test_a_re_encoded_manifest_is_never_what_is_verified() -> None:
    """Verification uses the bytes as received: a manifest re-encoded with an
    unknown field dropped no longer matches its signature."""
    key = Ed25519PrivateKey.generate()
    raw = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    manifest = delivery_pb2.DeliveryManifest(delivery_id=DELIVERY, run_id="r", robot_id=ROBOT)
    # An unknown field (number 99, varint 1) appended, as a newer platform might send.
    received = manifest.SerializeToString() + b"\x98\x06\x01"
    signature = key.sign(received)
    keys = {key_id_of(raw): raw}
    assert verify(keys, key_id_of(raw), received, signature) is None
    reencoded = delivery_pb2.DeliveryManifest.FromString(received)
    # Message.DiscardUnknownFields; the protobuf stubs for Python 3.8 do not declare it.
    getattr(reencoded, "DiscardUnknownFields")()  # noqa: B009
    assert verify(keys, key_id_of(raw), reencoded.SerializeToString(), signature) == "BAD_SIGNATURE"


class Harness:
    def __init__(self, tmp: Path, files: dict[str, bytes], robot: str = ROBOT) -> None:
        self.key = Ed25519PrivateKey.generate()
        raw = self.key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.key_id = key_id_of(raw)
        self.store = MemStore({self.key_id: raw})
        self.missions = tmp / "missions"
        self.graphs = tmp / "graphs"
        self.missions.mkdir()
        self.graphs.mkdir()
        self.served = dict(files)
        self.fetched: list[str] = []
        self.written = 0

        def fetch(_delivery: str, sha256: bytes, _size: int) -> bytes:
            self.fetched.append(sha256.hex())
            for data in self.served.values():
                if hashlib.sha256(data).digest() == sha256:
                    return data
            raise RuntimeError("not_offered")

        def on_written() -> None:
            self.written += 1

        self.deliveries = Deliveries(
            robot_id=robot,
            store=self.store,
            folders=Folders(self.missions, self.graphs, keep_missions=2),
            fetch=fetch,
            on_written=on_written,
        )

    def offer(
        self,
        files: dict[str, tuple[delivery_pb2.DeliveryFileRole.ValueType, bytes]],
        delivery: str = DELIVERY,
        robot: str = ROBOT,
    ) -> delivery_pb2.DeliveryOffer:
        manifest = delivery_pb2.DeliveryManifest(
            delivery_id=delivery,
            run_id="4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a",
            robot_id=robot,
            files=[
                delivery_pb2.DeliveryFile(
                    role=role, name=name, size=len(data), sha256=hashlib.sha256(data).digest()
                )
                for name, (role, data) in files.items()
            ],
        ).SerializeToString()
        return delivery_pb2.DeliveryOffer(
            manifest=manifest, signature=self.key.sign(manifest), key_id=self.key_id
        )


def mission(run: str, graph: str) -> bytes:
    return json.dumps(
        {
            "mission_id": run,
            "mission_steps": [
                {"action": "relocate", "graph_file": f"/var/lib/humanagi-graphs/{graph}"}
            ],
        }
    ).encode()


def test_writes_verified_files_atomically_and_answers_written(tmp_path: Path) -> None:
    graph = b'{"graph": []}'
    m = mission("run-1", "humanagi-g-1.json")
    h = Harness(tmp_path, {"m": m, "g": graph})
    ack = h.deliveries.handle(
        h.offer(
            {
                "humanagi-m-run-1.json": (V.DELIVERY_FILE_ROLE_MISSION, m),
                "humanagi-g-1.json": (V.DELIVERY_FILE_ROLE_GRAPH, graph),
            }
        )
    )
    assert ack.state == V.DELIVERY_STATE_WRITTEN
    assert (h.missions / "humanagi-m-run-1.json").read_bytes() == m
    assert (h.graphs / "humanagi-g-1.json").read_bytes() == graph
    assert h.written == 1
    assert not [p for p in h.missions.iterdir() if p.name.startswith(".humanagi-tmp-")]


def test_a_repeated_offer_gets_the_same_answer_without_fetching_again(tmp_path: Path) -> None:
    m = mission("run-1", "humanagi-g-1.json")
    h = Harness(tmp_path, {"m": m})
    offer = h.offer({"humanagi-m-run-1.json": (V.DELIVERY_FILE_ROLE_MISSION, m)})
    first = h.deliveries.handle(offer)
    second = h.deliveries.handle(offer)
    assert first == second
    assert len(h.fetched) == 1


def test_a_file_already_held_is_not_fetched(tmp_path: Path) -> None:
    graph = b'{"graph": [1]}'
    h = Harness(tmp_path, {"g": graph})
    (h.graphs / "humanagi-g-1.json").write_bytes(graph)
    ack = h.deliveries.handle(h.offer({"humanagi-g-1.json": (V.DELIVERY_FILE_ROLE_GRAPH, graph)}))
    assert ack.state == V.DELIVERY_STATE_WRITTEN
    assert h.fetched == []


@pytest.mark.parametrize(
    ("case", "reason"),
    [
        ("wrong_robot", V.DELIVERY_REJECT_REASON_WRONG_ROBOT),
        ("bad_signature", V.DELIVERY_REJECT_REASON_BAD_SIGNATURE),
        ("unknown_key", V.DELIVERY_REJECT_REASON_UNKNOWN_KEY),
        ("hash_mismatch", V.DELIVERY_REJECT_REASON_HASH_MISMATCH),
        ("fetch_failed", V.DELIVERY_REJECT_REASON_FETCH_FAILED),
        ("foreign_name", V.DELIVERY_REJECT_REASON_WRITE_FAILED),
    ],
)
def test_each_refusal_writes_nothing(tmp_path: Path, case: str, reason: int) -> None:
    m = mission("run-1", "humanagi-g-1.json")
    h = Harness(tmp_path, {"m": m})
    name = "route-a.json" if case == "foreign_name" else "humanagi-m-run-1.json"
    offer = h.offer(
        {name: (V.DELIVERY_FILE_ROLE_MISSION, m)},
        robot="another-robot" if case == "wrong_robot" else ROBOT,
    )
    if case == "bad_signature":
        offer.signature = bytes(64)
    if case == "unknown_key":
        offer.key_id = "ffffffffffffffff"
    if case == "hash_mismatch":
        # ingest serves bytes of the right size whose hash differs from the offer.
        def wrong(_d: str, _s: bytes, size: int) -> bytes:
            return b"x" * size

        h.deliveries._fetch = wrong
    if case == "fetch_failed":
        h.served = {}
    ack = h.deliveries.handle(offer)
    assert ack.state == V.DELIVERY_STATE_REJECTED
    assert ack.reject_reason == reason
    assert list(h.missions.iterdir()) == []


def test_never_touches_a_file_it_did_not_write_and_keeps_the_newest_missions(
    tmp_path: Path,
) -> None:
    h = Harness(tmp_path, {})
    (h.missions / "route-a.json").write_text("{}")
    for i in range(4):
        graph = f'{{"graph": [{i}]}}'.encode()
        m = mission(f"run-{i}", f"humanagi-g-{i}.json")
        h.served = {"m": m, "g": graph}
        h.deliveries.handle(
            h.offer(
                {
                    f"humanagi-m-run-{i}.json": (V.DELIVERY_FILE_ROLE_MISSION, m),
                    f"humanagi-g-{i}.json": (V.DELIVERY_FILE_ROLE_GRAPH, graph),
                },
                delivery=f"7c6b5a49-3827-4615-8a04-f3e2d1c0b9a{i}",
            )
        )
    names = sorted(p.name for p in h.missions.iterdir())
    assert "route-a.json" in names
    assert len([n for n in names if n.startswith("humanagi-m-")]) == 2
    assert len(list(h.graphs.iterdir())) == 2


def test_reads_the_map_registry(tmp_path: Path) -> None:
    path = tmp_path / "maps.json"
    path.write_text(
        json.dumps(
            {
                "maps": [
                    {"map_id": "m1", "pcd_file": "site.pcd", "pcd_dir": "/data/maps"},
                    {"map_id": ""},
                ]
            }
        )
    )
    reg = read_registry(path)
    assert reg is not None
    assert [(e.map_id, e.pcd_file, e.pcd_dir) for e in reg.entries] == [
        ("m1", "site.pcd", "/data/maps")
    ]
    assert read_registry(tmp_path / "missing.json") is None


def test_the_dev_seed_key_format_is_base64_of_the_raw_key() -> None:
    assert len(base64.b64decode(base64.b64encode(TEST_PUBLIC))) == 32


def test_every_event_the_shim_logs_is_registered() -> None:
    """An unregistered event name raises inside a thread (found by the F-18a integration test)."""
    import re

    from humanagi_shim.logs import EVENTS

    src = Path(__file__).resolve().parents[2] / "src" / "humanagi_shim"
    names = set()
    for path in src.glob("*.py"):
        names |= set(re.findall(r'\.event\(\s*"([a-z_]+\.[a-z_]+)"', path.read_text()))
    assert names, "no log events found"
    assert names <= set(EVENTS), names - set(EVENTS)
