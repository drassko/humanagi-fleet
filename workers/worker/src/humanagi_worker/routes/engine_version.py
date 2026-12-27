"""The engine version (F-16 TP §3, plan item 8).

The Python twin of `packages/shared/src/routes/engine-version.json`, which the
worker image does not contain; `tests/routes/test_engine_version.py` fails
when the two differ, as `humanagi_db/queues.py` mirrors `queues.json`. A tables
row built by a lower engine version is stale and is rebuilt.
"""

ENGINE_VERSION = 1
