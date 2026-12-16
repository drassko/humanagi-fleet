from types import SimpleNamespace

from agent.status_bridge import _translate_state


def _status(top, phase=0, err=0):
    return SimpleNamespace(top_state=top, mission_phase=phase, error_reason=err)


def test_idle_maps_to_idle():
    assert _translate_state(_status(1)) == 0


def test_mission_phases_map_to_flat_states():
    assert [_translate_state(_status(2, p)) for p in (1, 2, 3, 4, 5)] == [1, 2, 3, 4, 5]


def test_emergency_stop_is_distinct_from_error():
    assert _translate_state(_status(3, err=1)) == 7
    assert _translate_state(_status(3, err=2)) == 6
