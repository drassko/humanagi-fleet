# Synthetic test data (CLAUDE.md §5.2).
"""Today's agent through the shim to a stand-in robot-link (F-41, Technical Plan §11).

Only the cases no conformance scenario covers; the scenarios run through the
same harness from packages/robot-sim (shim-conformance.test.ts).
"""

from __future__ import annotations

import ipaddress
import subprocess
import sys
import time
from pathlib import Path

import pytest
from humanagi.robot.v1 import commands_pb2, events_pb2, state_pb2

from ..harness import fake_link
from .conftest import CERTS, Rig, new_command

R = commands_pb2
TLS13_SUPPORTED_VERSIONS = bytes.fromhex("002b00020304")


def test_tls13(rig: Rig) -> None:
    """The agent's real client and the shim agree on TLS 1.3 (G1)."""
    record = (rig.work / "first_server_record.bin").read_bytes()
    assert record[0] == 0x16, "a TLS handshake record"
    assert record[5] == 0x02, "a ServerHello"
    assert TLS13_SUPPORTED_VERSIONS in record, "supported_versions: TLS 1.3"


def test_gateway_link_up(rig: Rig) -> None:
    """The agent, unchanged, reaches the shim as its gateway (G1)."""
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if "gateway link up" in (rig.work / "agent.log").read_text():
            return
        time.sleep(0.2)
    pytest.fail("the agent never logged 'gateway link up'")


def kernel_address(hex_address: str) -> str:
    """An address as /proc/net/tcp{,6} prints it: 32-bit words, each little-endian.

    An IPv4-mapped IPv6 address (::ffff:127.0.0.1, how grpcio binds 127.0.0.1 on
    Linux) is given as its IPv4 address.
    """
    raw = b"".join(
        bytes.fromhex(hex_address[i : i + 8])[::-1] for i in range(0, len(hex_address), 8)
    )
    if len(raw) == 4:
        return str(ipaddress.IPv4Address(raw))
    v6 = ipaddress.IPv6Address(raw)
    return str(v6.ipv4_mapped) if v6.ipv4_mapped else str(v6)


def test_kernel_addresses_decode() -> None:
    assert kernel_address("0100007F") == "127.0.0.1"
    assert kernel_address("0000000000000000FFFF00000100007F") == "127.0.0.1"
    assert kernel_address("00000000000000000000000000000000") == "::"


def listening_addresses(port: int) -> set[str]:
    """The local addresses with a TCP socket listening on `port`."""
    if sys.platform.startswith("linux"):
        found = set()
        for table in ("/proc/net/tcp", "/proc/net/tcp6"):
            try:
                lines = Path(table).read_text().splitlines()[1:]
            except FileNotFoundError:
                continue
            for line in lines:
                local, state = line.split()[1], line.split()[3]
                address, hex_port = local.split(":")
                if state == "0A" and int(hex_port, 16) == port:  # 0A: LISTEN
                    found.add(address)
        return {kernel_address(a) for a in found}
    out = subprocess.run(
        ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fn"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    return {line[1:].rsplit(":", 1)[0] for line in out.splitlines() if line.startswith("n")}


def test_loopback_only(rig: Rig) -> None:
    """The shim's listening sockets are all on 127.0.0.1 (G1, rule 1)."""
    shim_port = int((rig.work / "ports").read_text().split()[0])
    assert listening_addresses(shim_port) == {"127.0.0.1"}


def test_opening_order_and_identity(rig: Rig) -> None:
    """R2: Hello, ClockProbe, StateSnapshot, MissionInventory (G2)."""
    rig.link.wait_for(lambda e: e.WhichOneof("body") == "inventory")
    bodies = [e.WhichOneof("body") for e in rig.link.received[:4]]
    assert bodies == ["hello", "clock_probe", "state", "inventory"]
    hello = rig.link.received[0]
    assert hello.robot_id == "00000000-0000-4000-8000-0000000000b1"
    assert hello.hello.agent_kind == 2  # AGENT_KIND_SHIM
    assert hello.hello.agent_version.startswith("shim/")
    assert [e.seq for e in rig.link.received[:4]] == [1, 2, 3, 4]


def latch(rig: Rig, cid: str) -> str:
    stop = new_command(cid)
    stop.stop_request.reason = "Operator request"
    rig.command(stop)
    rig.ack(cid, R.ACK_STATE_COMPLETED)
    env = rig.state(lambda s: s.activity == state_pb2.ACTIVITY_ERROR and s.error.error_id)
    return env.state.error.error_id


def reset(cid: str, error_id: str) -> commands_pb2.Command:
    cmd = new_command(cid)
    cmd.revision = error_id
    cmd.reset.confirmed_by_person_id = "person-1"
    cmd.reset.confirmed_at.GetCurrentTime()
    return cmd


def test_new_error_id_after_restart(rig: Rig) -> None:
    """G4: after a shim restart, a reset naming the old error_id is refused."""
    old = latch(rig, "s1")
    streams = rig.link.streams
    since = rig.mark()
    rig.op(op="restart")
    rig.wait_ready(since)
    assert rig.link.streams > streams
    new = rig.state(lambda s: s.error.error_id and s.error.error_id != old).state.error.error_id
    rig.command(reset("r1", old))
    assert rig.ack("r1", R.ACK_STATE_REJECTED).reject_reason == R.REJECT_REASON_REVISION_MISMATCH
    rig.command(reset("r2", new))
    rig.ack("r2", R.ACK_STATE_COMPLETED)


def test_new_error_id_after_agent_drop(rig: Rig) -> None:
    """G4: the agent's channel dropping is a gap too."""
    old = latch(rig, "s2")
    since = rig.mark()
    rig.op(op="close")
    rig.wait_ready(since)
    rig.state(lambda s: s.error.error_id and s.error.error_id != old)
    rig.command(reset("r3", old))
    assert rig.ack("r3", R.ACK_STATE_REJECTED).reject_reason == R.REJECT_REASON_REVISION_MISMATCH


def test_agent_gone(rig: Rig) -> None:
    """CUJ 7: when the agent's channel drops, the shim closes its stream upstream."""
    ended = rig.link.ended
    rig.op(op="close")
    rig.link.wait_ended(ended + 1)


def test_dispatch_after_edit(rig: Rig) -> None:
    """G6: a file edited since the platform saw it is a revision mismatch."""
    seen = rig.mission_hash()
    rig.op(op="edit", name="example-mission.json", content='{"steps": []}')
    cmd = new_command("d1")
    cmd.revision = seen
    cmd.dispatch.run_id = "11111111-1111-4111-8111-111111111111"
    cmd.dispatch.robot_mission_name = "example-mission.json"
    rig.command(cmd)
    assert rig.ack("d1", R.ACK_STATE_REJECTED).reject_reason == R.REJECT_REASON_REVISION_MISMATCH


def test_events_survive_a_link_outage(rig: Rig) -> None:
    """G5: a mission that ends while robot-link is down is reported after it returns."""
    cmd = new_command("d2")
    cmd.revision = rig.mission_hash()
    cmd.dispatch.run_id = "22222222-2222-4222-8222-222222222222"
    cmd.dispatch.robot_mission_name = "example-mission.json"
    rig.command(cmd)
    rig.ack("d2", R.ACK_STATE_ACCEPTED)
    rig.server.stop(0)
    time.sleep(2.5)  # the mission (3 waypoints) ends while the link is down
    server, link = fake_link.serve(CERTS, rig.port)
    rig.server, rig.link = server, link
    finished = link.wait_for(
        lambda e: (
            e.WhichOneof("body") == "event"
            and e.event.type == events_pb2.EVENT_TYPE_MISSION_FINISHED
        ),
        timeout=40,
    )
    assert finished.event.run_id == "22222222-2222-4222-8222-222222222222"
    assert finished.event.age_ms > 0


def test_a_delivered_mission_reaches_the_agent_by_name(rig: Rig) -> None:
    """F-18a §9: an offered compiled mission is fetched, written and dispatched by its name."""
    import hashlib
    import json
    import uuid

    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from humanagi.robot.v1 import delivery_pb2

    from humanagi_shim.keys import key_id_of

    repo = Path(__file__).resolve().parents[4]
    # The reduced real mission of fixture site A, relocating on the delivered graph as the
    # compiler writes it (graph_file under GRAPHS_DIR's default path).
    graph_name = "humanagi-g-synthetic-v1-000000000000.json"
    source = json.loads(
        (repo / "packages" / "shared" / "fixtures" / "maps" / "site-a" / "mission.json").read_text()
    )
    for step in source["mission_steps"]:
        if step.get("action") == "relocate":
            step["graph_file"] = f"/var/lib/humanagi-graphs/{graph_name}"
    mission = json.dumps(source).encode()
    graph = b'{"synthetic": true}'
    delivery_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    name = f"humanagi-m-{run_id}.json"
    manifest = delivery_pb2.DeliveryManifest(
        delivery_id=delivery_id,
        run_id=run_id,
        robot_id="00000000-0000-4000-8000-0000000000b1",
        files=[
            delivery_pb2.DeliveryFile(
                role=delivery_pb2.DELIVERY_FILE_ROLE_MISSION,
                name=name,
                size=len(mission),
                sha256=hashlib.sha256(mission).digest(),
            ),
            delivery_pb2.DeliveryFile(
                role=delivery_pb2.DELIVERY_FILE_ROLE_GRAPH,
                name=graph_name,
                size=len(graph),
                sha256=hashlib.sha256(graph).digest(),
            ),
        ],
    ).SerializeToString()
    raw = rig.signing_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    rig.link.ingest.offer(delivery_id, [mission, graph])
    since = rig.mark()
    rig.link.send_offer(
        delivery_pb2.DeliveryOffer(
            manifest=manifest, signature=rig.signing_key.sign(manifest), key_id=key_id_of(raw)
        )
    )
    ack = rig.link.wait_for(
        lambda e: (
            e.WhichOneof("body") == "delivery_ack" and e.delivery_ack.delivery_id == delivery_id
        ),
        30,
        start=since,
    ).delivery_ack
    assert ack.state == delivery_pb2.DELIVERY_STATE_WRITTEN
    assert (rig.work / "missions" / name).read_bytes() == mission
    assert (rig.work / "graphs" / graph_name).read_bytes() == graph
    # The inventory lists humanagi- files first.
    inv = rig.link.wait_for(
        lambda e: (
            e.WhichOneof("body") == "inventory" and any(f.name == name for f in e.inventory.files)
        ),
        30,
        start=since,
    )
    assert inv.inventory.files[0].name == name
    cmd = new_command("d-delivered")
    cmd.revision = hashlib.sha256(mission).hexdigest()
    cmd.dispatch.run_id = run_id
    cmd.dispatch.robot_mission_name = name
    rig.command(cmd)
    rig.ack("d-delivered", R.ACK_STATE_ACCEPTED, timeout=30)
