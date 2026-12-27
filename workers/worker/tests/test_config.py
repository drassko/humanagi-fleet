"""The worker's configuration (F-20a item 48)."""

from __future__ import annotations

from pathlib import Path

import pytest

from humanagi_worker.config import ConfigError, load

# Synthetic values (CLAUDE.md §5.2), not real secrets.
SECRETS = {"DB_PASSWORD": "db-pw", "S3_ACCESS_KEY": "ak", "S3_SECRET_KEY": "sk"}


def test_defaults() -> None:
    c = load(SECRETS)
    assert (c.db_host, c.db_port, c.db_name, c.db_user) == (
        "postgres",
        5432,
        "humanagi",
        "humanagi_worker",
    )
    assert c.ca_file == Path("/etc/humanagi/tls/ca.pem")
    assert c.s3_endpoint == "https://objectstore:9000"
    assert c.s3_host_port == "objectstore:9000"
    assert (c.s3_region, c.s3_bucket) == ("us-east-1", "humanagi")
    assert (c.concurrency, c.stop_grace_s, c.log_level, c.test_hooks) == (2, 30.0, "info", False)


@pytest.mark.parametrize("name", sorted(SECRETS))
def test_a_missing_secret_names_the_variable_only(name: str) -> None:
    env = {k: v for k, v in SECRETS.items() if k != name}
    with pytest.raises(ConfigError, match=name):
        load(env)


def test_secrets_never_appear_in_the_repr() -> None:
    text = repr(load(SECRETS))
    for value in SECRETS.values():
        assert f"'{value}'" not in text


@pytest.mark.parametrize("endpoint", ["http://objectstore:9000", "objectstore:9000", "https://"])
def test_the_endpoint_must_be_https(endpoint: str) -> None:
    with pytest.raises(ConfigError, match="S3_ENDPOINT"):
        load({**SECRETS, "S3_ENDPOINT": endpoint})


@pytest.mark.parametrize("value", ["0", "5", "two"])
def test_concurrency_must_be_1_to_4(value: str) -> None:
    with pytest.raises(ConfigError, match="WORKER_CONCURRENCY"):
        load({**SECRETS, "WORKER_CONCURRENCY": value})


@pytest.mark.parametrize("value", ["1", "4"])
def test_concurrency_bounds_are_accepted(value: str) -> None:
    assert load({**SECRETS, "WORKER_CONCURRENCY": value}).concurrency == int(value)


def test_test_hooks_and_level() -> None:
    c = load({**SECRETS, "WORKER_TEST_HOOKS": "1", "LOG_LEVEL": "DEBUG"})
    assert c.test_hooks and c.log_level == "debug"
    with pytest.raises(ConfigError):
        load({**SECRETS, "WORKER_TEST_HOOKS": "yes"})
    with pytest.raises(ConfigError):
        load({**SECRETS, "LOG_LEVEL": "loud"})


def test_the_map_sensor_height_is_optional_and_checked() -> None:
    assert load(SECRETS).map_sensor_height_m is None
    assert load({**SECRETS, "MAP_SENSOR_HEIGHT_M": "0.45"}).map_sensor_height_m == 0.45
    for bad in ("high", "0", "5"):
        with pytest.raises(ConfigError, match="MAP_SENSOR_HEIGHT_M"):
            load({**SECRETS, "MAP_SENSOR_HEIGHT_M": bad})


# F-16 (plan item 26): plan slots.
def test_plan_slots_default_to_1_and_accept_2() -> None:
    assert load(SECRETS).plan_slots == 1
    assert load({**SECRETS, "WORKER_PLAN_SLOTS": "2"}).plan_slots == 2


@pytest.mark.parametrize("value", ["0", "3", "x", "-1"])
def test_plan_slots_must_be_1_or_2(value: str) -> None:
    with pytest.raises(ConfigError, match="WORKER_PLAN_SLOTS"):
        load({**SECRETS, "WORKER_PLAN_SLOTS": value})
