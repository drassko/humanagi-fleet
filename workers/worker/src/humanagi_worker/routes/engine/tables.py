"""Travel tables and blob format 1 (F-16 TP §3, plan item 4).

For n nodes in ascending id order, four n × n arrays and an arc table:

- `cost`: least cost from i to j (inf when unreachable);
- `time`: travel time along that least-cost path, without navigate overhead;
- `next`: index of the next node on that path (-1 when unreachable or i = j);
- `bfs`: the legacy robot's BFS parent of j in a search from i (-1 when unreachable).

`next` is taken on trees rooted at each destination: among the successors k of
i with cost(i, k) + cost[k][j] equal to cost[i][j] (within 1e-9), the smallest
id. Following `next[.][j]` therefore stays on j's tree, ties go to the smaller
id, and hop times summed along the walked path equal `time[i][j]`.

`bfs` replicates `PathFinder::findPathBFS`: a queue from i, neighbours in the
`route_nodes.neighbors` order, first visit wins, ignoring direction. Neighbour
ids missing from the graph are never expanded, as in the C++, so they cannot be
a parent of a node that exists.
"""

from __future__ import annotations

import struct
import zlib
from collections import deque
from dataclasses import dataclass

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

from humanagi_worker.routes.engine.space import (
    SOURCE_ASSUMED,
    SOURCE_EDGE_SETTING,
    Arc,
    Params,
    Space,
)

MAGIC = b"HFRT"
FORMAT = 1
TIE_EPS = 1e-9
_HEADER = struct.Struct("<4sHHIIfff")
_ARC = struct.Struct("<iiffBBBxf")
_SOURCES = {SOURCE_EDGE_SETTING: 0, SOURCE_ASSUMED: 1}
_SOURCE_NAMES = {v: k for k, v in _SOURCES.items()}


@dataclass
class Tables:
    node_ids: list[int]
    cost: np.ndarray  # float32 n × n
    time: np.ndarray  # float32 n × n
    next: np.ndarray  # int16 n × n
    bfs: np.ndarray  # int16 n × n
    arcs: dict[tuple[int, int], Arc]
    params: Params

    @property
    def index(self) -> dict[int, int]:
        return {nid: i for i, nid in enumerate(self.node_ids)}


def build_tables(space: Space) -> Tables:
    n = len(space.node_ids)
    idx = space.index
    arc_list = sorted(space.arcs.values(), key=lambda r: (r.a, r.b))
    rows = np.array([idx[r.a] for r in arc_list], dtype=np.int64)
    cols = np.array([idx[r.b] for r in arc_list], dtype=np.int64)
    costs = np.array([r.cost for r in arc_list], dtype=np.float64)
    times = np.array([r.time_s for r in arc_list], dtype=np.float64)
    if n == 0:
        empty = np.zeros((0, 0), dtype=np.float32)
        return Tables(
            [],
            empty,
            empty,
            empty.astype(np.int16),
            empty.astype(np.int16),
            dict(space.arcs),
            space.params,
        )
    graph = csr_matrix((costs, (rows, cols)), shape=(n, n))
    dist = np.asarray(dijkstra(graph, directed=True), dtype=np.float64)

    nxt = np.full((n, n), -1, dtype=np.int64)
    # Arcs in (from id, to id) order, so the first arc that fits is the smallest successor.
    for r, c, w in zip(rows, cols, costs, strict=True):
        target = dist[r]
        through = w + dist[c]
        with np.errstate(invalid="ignore"):  # inf - inf where j is unreachable
            close = np.abs(through - target) <= TIE_EPS * np.maximum(1.0, target)
        fits = np.isfinite(target) & close
        fits[r] = False
        take = fits & (nxt[r] == -1)
        nxt[r, take] = c

    arc_time = {(int(r), int(c)): float(t) for r, c, t in zip(rows, cols, times, strict=True)}
    time = np.full((n, n), np.inf, dtype=np.float64)
    np.fill_diagonal(time, 0.0)
    for j in range(n):
        done = np.zeros(n, dtype=bool)
        done[j] = True
        for i in range(n):
            if done[i] or nxt[i, j] < 0:
                continue
            chain: list[int] = []
            k = i
            while not done[k] and nxt[k, j] >= 0:
                chain.append(k)
                k = int(nxt[k, j])
            for m in reversed(chain):
                step = int(nxt[m, j])
                time[m, j] = arc_time[(m, step)] + time[step, j]
                done[m] = True

    bfs = np.full((n, n), -1, dtype=np.int64)
    for s in range(n):
        start = space.node_ids[s]
        seen = {start}
        queue: deque[int] = deque([start])
        while queue:
            u = queue.popleft()
            if u not in idx:
                continue
            for v in space.neighbors.get(u, []):
                if v in seen:
                    continue
                seen.add(v)
                if v in idx:
                    bfs[s, idx[v]] = idx[u]
                queue.append(v)

    return Tables(
        list(space.node_ids),
        dist.astype(np.float32),
        time.astype(np.float32),
        nxt.astype(np.int16),
        bfs.astype(np.int16),
        dict(space.arcs),
        space.params,
    )


def encode(tables: Tables, level: int = 6) -> bytes:
    """Blob format 1 (TP §3): header, node ids, four arrays, arc records; zlib-compressed."""
    n = len(tables.node_ids)
    arcs = sorted(tables.arcs.values(), key=lambda r: (r.a, r.b))
    p = tables.params
    parts = [
        _HEADER.pack(
            MAGIC, FORMAT, 0, n, len(arcs), p.hop_overhead_s, p.navigate_overhead_s, p.blind_factor
        ),
        np.asarray(tables.node_ids, dtype="<i4").tobytes(),
        np.asarray(tables.cost, dtype="<f4").tobytes(),
        np.asarray(tables.time, dtype="<f4").tobytes(),
        np.asarray(tables.next, dtype="<i2").tobytes(),
        np.asarray(tables.bfs, dtype="<i2").tobytes(),
    ]
    for r in arcs:
        parts.append(
            _ARC.pack(
                r.a,
                r.b,
                r.length_m,
                r.speed_mps,
                _SOURCES[r.speed_source],
                1 if r.blind else 0,
                1 if r.one_way else 0,
                r.time_s,
            )
        )
    return zlib.compress(b"".join(parts), level)


def decode_body(blob: bytes) -> bytes:
    return zlib.decompress(blob)


def decode(blob: bytes) -> Tables:
    body = decode_body(blob)
    magic, fmt, _reserved, n, arc_count, hop, nav, blind = _HEADER.unpack_from(body, 0)
    if magic != MAGIC or fmt != FORMAT:
        raise ValueError("unknown tables format")
    off = _HEADER.size
    node_ids = np.frombuffer(body, dtype="<i4", count=n, offset=off).tolist()
    off += 4 * n

    def take(dtype: str, size: int) -> np.ndarray:
        nonlocal off
        arr = np.frombuffer(body, dtype=dtype, count=n * n, offset=off).reshape(n, n).copy()
        off += size * n * n
        return arr

    cost = take("<f4", 4)
    time = take("<f4", 4)
    nxt = take("<i2", 2)
    bfs = take("<i2", 2)
    arcs: dict[tuple[int, int], Arc] = {}
    for _ in range(arc_count):
        a, b, length, speed, source, bl, ow, t = _ARC.unpack_from(body, off)
        off += _ARC.size
        arcs[(a, b)] = Arc(a, b, length, speed, _SOURCE_NAMES[source], bool(bl), bool(ow), t, 0.0)
    return Tables(node_ids, cost, time, nxt, bfs, arcs, Params(hop, nav, blind))
