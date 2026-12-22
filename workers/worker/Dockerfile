# syntax=docker/dockerfile:1
# The worker image (F-20a item 39). Build context: the repository root.
#   build    the worker and humanagi_db installed from their lock files, no dev tools
#   test     build plus the dev group and packages/db/python/tests_db (worker-pytest)
#   runtime  the worker: `python -m humanagi_worker`, as user worker (UID 10002)
#
# Packages are installed at build time, where the build has network access; the
# container runs on the `internal` network only, with no route out (ADR-0028).

FROM ghcr.io/astral-sh/uv:0.13.15@sha256:9e1afff0fa28872489c48436636abdb8b81f1a7cb4ad2052e73cb28b834f0027 AS uv

FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PROJECT_ENVIRONMENT=/app/.venv \
    UV_PYTHON=/usr/local/bin/python3 \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1
WORKDIR /app
# Same layout as the repository: the worker's lock file names humanagi-db by
# its relative path, and both are installed editable, so the paths must stay.
COPY packages/db/python /app/packages/db/python
COPY workers/worker /app/workers/worker
RUN uv sync --locked --no-dev --project workers/worker

FROM build AS test
RUN uv sync --locked --project workers/worker
ENV PATH=/app/.venv/bin:$PATH
WORKDIR /app/packages/db/python
CMD ["/app/.venv/bin/pytest", "-q", "/app/packages/db/python/tests_db"]

FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS runtime
RUN groupadd --system --gid 10002 worker \
 && useradd --system --uid 10002 --gid worker --no-create-home --shell /usr/sbin/nologin worker
# Owned by root and read-only for the worker user.
COPY --from=build /app/.venv /app/.venv
COPY --from=build /app/packages/db/python/src /app/packages/db/python/src
COPY --from=build /app/workers/worker/src /app/workers/worker/src
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
USER worker
ENTRYPOINT ["python", "-m", "humanagi_worker"]
