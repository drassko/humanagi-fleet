"""Checks that the worker's storage key reaches map files only (F-20a §12).

`python -m humanagi_worker.storageprobe`, with the worker's own key:
- put, stat and delete under a throwaway maps/ key must all succeed;
- a put under robots/ must fail with AccessDenied.

Exit 0: the policy holds; 1: the policy is wrong; 2: the probe is broken.
"""

from __future__ import annotations

import io
import sys
import uuid

from minio.error import S3Error

from humanagi_worker.config import ConfigError, load
from humanagi_worker.storage import ObjectStore

ZERO = "00000000-0000-0000-0000-000000000000"
MAPS_PREFIX = f"t/{ZERO}/sites/{ZERO}/maps/probe/"
ROBOTS_KEY = f"t/{ZERO}/robots/probe"


def probe(store: ObjectStore) -> tuple[int, str]:
    body = b"storage probe"
    key = f"{MAPS_PREFIX}{uuid.uuid4()}"
    try:
        store.put(key, io.BytesIO(body), len(body), "text/plain")
        store.stat(key)
        store.delete(key)
    except S3Error as err:
        if err.code == "AccessDenied":
            return 1, f"maps/ refused: {err.code}"
        return 2, f"maps/ failed: {err.code}"
    except Exception as err:
        return 2, f"maps/ failed: {type(err).__name__}"
    try:
        store.put(ROBOTS_KEY, io.BytesIO(body), len(body), "text/plain")
    except S3Error as err:
        if err.code == "AccessDenied":
            return 0, "maps/ allowed, robots/ refused"
        return 2, f"robots/ failed: {err.code}"
    except Exception as err:
        return 2, f"robots/ failed: {type(err).__name__}"
    try:
        store.delete(ROBOTS_KEY)
    except Exception:  # noqa: S110 - the policy is already shown wrong
        pass
    return 1, "robots/ was allowed"


def main() -> int:
    try:
        store = ObjectStore.from_config(load())
    except (ConfigError, OSError) as err:
        print(f"probe broken: {type(err).__name__}")
        return 2
    code, message = probe(store)
    print(message)
    return code


if __name__ == "__main__":
    sys.exit(main())
