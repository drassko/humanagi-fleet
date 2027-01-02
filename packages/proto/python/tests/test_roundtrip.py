"""Round trips of humanagi.robot.v1 in Python, and the shared Hello fixture (F-06)."""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from pathlib import Path

import pytest
from google.protobuf import json_format
from google.protobuf.message import Message
from google.protobuf.timestamp_pb2 import Timestamp

from humanagi.robot.v1 import (
    commands_pb2,
    common_pb2,
    delivery_pb2,
    envelope_pb2,
    events_pb2,
    guide_pb2,
    hello_pb2,
    ingest_pb2,
    missions_pb2,
    pose_pb2,
    routes_pb2,
    state_pb2,
)

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "synthetic"
SHA256 = bytes(range(32))
RUN_ID = "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a"
MODULES = [
    commands_pb2,
    delivery_pb2,
    envelope_pb2,
    events_pb2,
    guide_pb2,
    hello_pb2,
    ingest_pb2,
    missions_pb2,
    pose_pb2,
    routes_pb2,
    state_pb2,
]


def timestamp() -> Timestamp:
    ts = Timestamp()
    ts.FromDatetime(datetime(2026, 12, 16, 10, 42, 0, 250000, tzinfo=timezone.utc))
    return ts


def hello_envelope() -> envelope_pb2.Envelope:
    envelope = envelope_pb2.Envelope()
    json_format.Parse((FIXTURES / "hello-envelope.json").read_text(encoding="utf-8"), envelope)
    return envelope


def examples() -> list[Message]:
    mission_file = missions_pb2.RobotMissionFile(
        name="route-a.json", size_bytes=2048, sha256=SHA256
    )
    map_frame = pose_pb2.MapFramePosition(
        x_m=12.5, y_m=-3.25, heading_rad=1.5, map_version=3, confidence=0.75
    )
    pose = pose_pb2.Pose(map_frame=map_frame)
    dispatch = commands_pb2.DispatchCommand(run_id=RUN_ID, robot_mission_name="route-a.json")
    command = commands_pb2.Command(
        command_id="3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
        issued_at=timestamp(),
        ttl_ms=30000,
        revision=SHA256.hex(),
        dispatch=dispatch,
    )
    error = state_pb2.ErrorInfo(
        error_id="1e2d3c4b-5a69-4788-9a0b-c1d2e3f4a5b6",
        reason=state_pb2.ERROR_REASON_STOP_REQUEST,
        message="Stop request from the platform",
        reset_required=True,
    )
    progress = state_pb2.MissionProgress(
        reached_waypoints=3, total_waypoints=9, current_node=7, target_node=8, graph_id="graph-1"
    )
    battery = state_pb2.Battery(soc_percent=64, current_ma=-1200)
    registry_entry = delivery_pb2.MapRegistryEntry(
        map_id="map-7f3a", pcd_file="site-north.pcd", pcd_dir="/home/unitree/map"
    )
    manifest = delivery_pb2.DeliveryManifest(
        delivery_id="7c6b5a49-3827-4615-8a04-f3e2d1c0b9a8",
        run_id=RUN_ID,
        robot_id="0b8e7d6c-5a4f-4e3d-8c2b-1a0f9e8d7c6b",
        files=[
            delivery_pb2.DeliveryFile(
                role=delivery_pb2.DELIVERY_FILE_ROLE_MISSION,
                name="humanagi-m-" + RUN_ID + ".json",
                size=2048,
                sha256=SHA256,
            )
        ],
    )
    return [
        hello_envelope(),
        hello_envelope().hello,
        hello_pb2.CommandCapability(
            verb=common_pb2.COMMAND_VERB_STOP_REQUEST,
            effect=common_pb2.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR,
        ),
        state_pb2.StateSnapshot(
            activity=state_pb2.ACTIVITY_ERROR,
            run_id=RUN_ID,
            mission=state_pb2.MissionRef(robot_mission=mission_file),
            progress=progress,
            error=error,
            battery=battery,
            pose=pose,
            allowed_commands=[common_pb2.COMMAND_VERB_RESET],
            link=state_pb2.LinkInfo(type=state_pb2.LINK_TYPE_WIFI, signal_percent=80),
        ),
        state_pb2.LinkInfo(type=state_pb2.LINK_TYPE_CELLULAR_4G, signal_percent=55),
        state_pb2.MissionRef(robot_mission=mission_file),
        progress,
        error,
        battery,
        pose,
        map_frame,
        pose_pb2.GeoPosition(latitude_deg=41.9981, longitude_deg=21.4254, accuracy_m=2.5),
        pose_pb2.UnknownPosition(),
        events_pb2.Event(
            event_id="2f3e4d5c-6b7a-4980-8b1c-2d3e4f5a6b7c",
            type=events_pb2.EVENT_TYPE_WAYPOINT_SKIPPED,
            run_id=RUN_ID,
            node_id=7,
            node_name="Pump P-101",
            reason="Blocked for more than 20 s",
            age_ms=1500,
        ),
        missions_pb2.MissionInventory(files=[mission_file]),
        mission_file,
        command,
        dispatch,
        commands_pb2.PauseCommand(),
        commands_pb2.ResumeCommand(),
        commands_pb2.SkipPoiCommand(poi_id="poi-7", reason="Area closed"),
        commands_pb2.EndMissionCommand(),
        commands_pb2.StopRequestCommand(reason="Operator request"),
        commands_pb2.ResetCommand(
            confirmed_by_person_id="5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e", confirmed_at=timestamp()
        ),
        commands_pb2.CommandAck(
            command_id=command.command_id,
            state=commands_pb2.ACK_STATE_COMPLETED,
            run_id=RUN_ID,
            mission_result=common_pb2.MISSION_RESULT_DONE_CHARGING,
        ),
        commands_pb2.ClockProbe(probe_t0_ms=1000),
        commands_pb2.ClockSample(echo_t0_ms=1000, issued_at=timestamp()),
        routes_pb2.Route(),
        routes_pb2.RouteVersionRef(),
        routes_pb2.RoutePatch(),
        routes_pb2.RouteDeviation(),
        guide_pb2.ResolveRequest(),
        guide_pb2.ResolveResult(),
        ingest_pb2.Chunk(
            run_id=RUN_ID,
            file_id="file-1",
            index=4,
            data=b"\x01\x02\x03\x04",
            sha256=SHA256,
            last=True,
            file_sha256=SHA256,
            file_size=4194308,
        ),
        delivery_pb2.MapRegistry(entries=[registry_entry]),
        registry_entry,
        delivery_pb2.DeliveryOffer(
            manifest=manifest.SerializeToString(), signature=bytes(64), key_id="0123456789abcdef"
        ),
        manifest,
        manifest.files[0],
        delivery_pb2.DeliveryAck(
            delivery_id=manifest.delivery_id,
            state=delivery_pb2.DELIVERY_STATE_REJECTED,
            reject_reason=delivery_pb2.DELIVERY_REJECT_REASON_HASH_MISMATCH,
        ),
        ingest_pb2.FetchRequest(delivery_id=manifest.delivery_id, sha256=SHA256, from_index=0),
        ingest_pb2.FetchChunk(index=0, data=b"\x01\x02\x03\x04", sha256=SHA256, last=True),
        ingest_pb2.ChunkAck(
            file_id="file-1",
            index=4,
            state=ingest_pb2.CHUNK_STATE_REJECTED,
            reject_reason=ingest_pb2.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT,
        ),
    ]


def declared_messages() -> list[str]:
    names = []
    for module in MODULES:
        names.extend(module.DESCRIPTOR.message_types_by_name)
    return sorted(names)


def test_every_message_has_an_example() -> None:
    assert sorted(m.DESCRIPTOR.name for m in examples()) == declared_messages()


@pytest.mark.parametrize("message", examples(), ids=lambda m: str(m.DESCRIPTOR.name))
def test_round_trip(message: Message) -> None:
    decoded = type(message)()
    decoded.ParseFromString(message.SerializeToString())
    assert decoded == message


def test_fixture_bin_equals_fixture_json() -> None:
    decoded = envelope_pb2.Envelope()
    decoded.ParseFromString((FIXTURES / "hello-envelope.bin").read_bytes())
    expected = hello_envelope()
    assert decoded == expected
    assert decoded.seq == 1
    assert decoded.schema == "humanagi.robot.v1"
    assert decoded.hello.agent_kind == common_pb2.AGENT_KIND_SIMULATOR
    assert len(decoded.hello.supported_commands) == 7
    assert decoded.sent_at.ToMilliseconds() == expected.sent_at.ToMilliseconds()


def test_state_snapshot_without_link_decodes() -> None:
    """F-08: a snapshot from a robot that predates LinkInfo (field 15) decodes, link unset."""
    decoded = state_pb2.StateSnapshot()
    decoded.ParseFromString((FIXTURES / "state-snapshot-v1-without-link.bin").read_bytes())
    assert not decoded.HasField("link")
    assert decoded.activity == state_pb2.ACTIVITY_ERROR
    assert decoded.run_id == RUN_ID
    assert list(decoded.allowed_commands) == [common_pb2.COMMAND_VERB_RESET]
    link = state_pb2.LinkInfo()
    assert not link.HasField("signal_percent")


def test_sha256_bytes_and_hex() -> None:
    content = b"mission file contents"
    raw = hashlib.sha256(content).digest()
    mission_file = missions_pb2.RobotMissionFile(name="route-a.json", sha256=raw)
    command = commands_pb2.Command(revision=hashlib.sha256(content).hexdigest())
    assert len(mission_file.sha256) == 32
    assert len(command.revision) == 64
    assert command.revision == command.revision.lower()
    assert mission_file.sha256.hex() == command.revision
    assert bytes.fromhex(command.revision) == mission_file.sha256


# F-12: reject reasons 8-11 are additive within v1 (rule 18); numbers are never reused.
F12_REJECT_REASONS = [
    ("CHUNK_REJECT_REASON_MANIFEST_INVALID", 8),
    ("CHUNK_REJECT_REASON_MANIFEST_CONFLICT", 9),
    ("CHUNK_REJECT_REASON_NOT_LISTED", 10),
    ("CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED", 11),
]


@pytest.mark.parametrize(("name", "number"), F12_REJECT_REASONS)
def test_f12_reject_reason_round_trips(name: str, number: int) -> None:
    reason = ingest_pb2.ChunkRejectReason.Value(name)
    assert reason == number
    ack = ingest_pb2.ChunkAck(
        file_id="manifest.3fa9c2d1e0b4a7f6",
        index=0,
        state=ingest_pb2.CHUNK_STATE_REJECTED,
        reject_reason=reason,
    )
    decoded = ingest_pb2.ChunkAck()
    decoded.ParseFromString(ack.SerializeToString())
    assert decoded.reject_reason == number
    assert ingest_pb2.ChunkRejectReason.Name(decoded.reject_reason) == name


# F-18a: the delivery fixtures written by the TypeScript tests decode in Python.
def test_delivery_fixtures_decode() -> None:
    registry = delivery_pb2.MapRegistry()
    registry.ParseFromString((FIXTURES / "map-registry.bin").read_bytes())
    assert registry.entries[0].pcd_file == "site-north.pcd"
    ack = delivery_pb2.DeliveryAck()
    ack.ParseFromString((FIXTURES / "delivery-ack.bin").read_bytes())
    assert ack.reject_reason == delivery_pb2.DELIVERY_REJECT_REASON_HASH_MISMATCH
    offer = delivery_pb2.DeliveryOffer()
    offer.ParseFromString((FIXTURES / "delivery-offer.bin").read_bytes())
    manifest = delivery_pb2.DeliveryManifest()
    manifest.ParseFromString(offer.manifest)
    assert offer.key_id == "3097e2dee2cb4a34"
    assert len(offer.signature) == 64
    assert [f.role for f in manifest.files] == [
        delivery_pb2.DELIVERY_FILE_ROLE_MISSION,
        delivery_pb2.DELIVERY_FILE_ROLE_GRAPH,
    ]


def test_hello_fixture_lists_the_delivery_feature() -> None:
    hello = hello_envelope().hello
    assert list(hello.features) == [hello_pb2.FEATURE_DELIVERY_V1]
    assert list(hello.signing_key_ids) == ["0123456789abcdef"]


def test_mission_progress_step_fields_are_optional() -> None:
    """F-18b: completed_steps (7) and total_steps (8) are absent on older bytes, present when sent."""
    old = state_pb2.MissionProgress.FromString(bytes([0x08, 0x03, 0x10, 0x09]))
    assert old.reached_waypoints == 3
    assert not old.HasField("completed_steps")
    assert not old.HasField("total_steps")
    sent = state_pb2.MissionProgress(completed_steps=0, total_steps=60)
    assert list(sent.SerializeToString()) == [0x38, 0x00, 0x40, 60]
    back = state_pb2.MissionProgress.FromString(sent.SerializeToString())
    assert back.HasField("completed_steps") and back.completed_steps == 0
    assert back.total_steps == 60
