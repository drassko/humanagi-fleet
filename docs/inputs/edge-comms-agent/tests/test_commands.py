import json
import os

from agent.commands import CommandExecutor
from agent.mission_store import MissionStore


class FakeNav:
    def __init__(self):
        self.calls = []

    def start_mission(self, path):
        self.calls.append(("start", path))
        return "started"

    def cancel_mission(self):
        self.calls.append(("cancel",))

    def emergency_stop(self, reason):
        self.calls.append(("estop", reason))

    def clear_error(self, ack):
        self.calls.append(("clear", ack))


def test_relative_mission_file_resolves_inside_missions_dir(tmp_path):
    nav = FakeNav()
    ex = CommandExecutor(nav, MissionStore(str(tmp_path)))
    assert ex.start_mission("lab") == "started"
    assert nav.calls == [("start", os.path.join(str(tmp_path), "lab.json"))]


def test_absolute_mission_file_passes_through(tmp_path):
    nav = FakeNav()
    CommandExecutor(nav, MissionStore(str(tmp_path))).start_mission("/home/unitree/missions/lab.json")
    assert nav.calls == [("start", "/home/unitree/missions/lab.json")]


def test_transmitted_json_is_written_then_started(tmp_path):
    nav = FakeNav()
    body = json.dumps({"mission_id": "m"})
    CommandExecutor(nav, MissionStore(str(tmp_path))).start_mission("../evil", body)
    path = nav.calls[0][1]
    assert path == os.path.join(str(tmp_path), "evil.json")
    assert open(path).read() == body


def test_other_commands_delegate(tmp_path):
    nav = FakeNav()
    ex = CommandExecutor(nav, MissionStore(str(tmp_path)))
    ex.cancel_mission()
    ex.emergency_stop("operator")
    ex.clear_error(True)
    assert nav.calls == [("cancel",), ("estop", "operator"), ("clear", True)]


def test_auth_metadata_carries_identity(tmp_path):
    from conftest import make_config
    cfg = make_config(tmp_path)
    assert cfg.auth_metadata("k") == [("x-api-key", "k"), ("x-robot-id", "TEST-ROBOT"), ("x-robot-secret", "s" * 64)]


def test_missing_or_weak_secret_refuses_to_start(tmp_path):
    import pytest
    from agent.config import _load_robot_secret
    with pytest.raises(ValueError, match="not readable"):
        _load_robot_secret(str(tmp_path / "nope"))
    weak = tmp_path / "weak"
    weak.write_text("abc\n")
    with pytest.raises(ValueError, match="at least 32"):
        _load_robot_secret(str(weak))
    good = tmp_path / "good"
    good.write_text("f" * 64 + "\n")
    assert _load_robot_secret(str(good)) == "f" * 64
