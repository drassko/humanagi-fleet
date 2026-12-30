// The joined-leg benchmark (F-17b plan item 11; NFR-22). Dev and CI only; never part
// of an install. No synthetic data: site A's committed parity tables, built from the
// reduced sample map in packages/shared/fixtures/maps (its SOURCE.md records the source).
//
//   bench-route-leg.ts [--baseline <file>]
//     Builds one joined leg with 8 via-points on site A's tables in batches of 1,000 (one
//     warm-up batch, then 7) and prints the median batch time in ms as JSON: one leg takes
//     microseconds, too little to time alone on a shared runner. With --baseline it exits 1 when the median is over 2 × the
//     file's `median_ms`; while `median_ms` is null it prints the median and passes (the
//     first CI run's median is copied into the file by hand, as F-16 did).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { decodeTables, legOf, legVia, type Tables } from "../src/db/route-tables.js";

const BATCHES = 7;
const PER_BATCH = 1000;
const SLOWER_THAN = 2;
const FIXTURES = new URL("../../../packages/shared/fixtures/routes/", import.meta.url);

const { values } = parseArgs({ options: { baseline: { type: "string" } } });
const tables = decodeTables(readFileSync(new URL("tables-site-a.bin", FIXTURES))) as Tables;
const reach = tables.nodeIds.filter(
  (n) => n !== 0 && legOf(tables, 0, n).nodes.length > 0 && legOf(tables, n, 0).nodes.length > 0,
);
// Ten spread-out nodes of the main component: the ends and 8 via-points.
const step = Math.max(1, Math.floor(reach.length / 10));
const picks = Array.from({ length: 10 }, (_, i) => reach[(i * step) % reach.length] as number);
const [from, to, ...via] = picks as [number, number, ...number[]];

const batch = (): number => {
  const t0 = performance.now();
  let nodes = 0;
  for (let i = 0; i < PER_BATCH; i += 1) nodes += legVia(tables, from, via, to).nodes.length;
  if (nodes === 0) throw new Error("the benchmark leg is unreachable");
  return performance.now() - t0;
};
batch(); // warm-up
const times = Array.from({ length: BATCHES }, batch).sort((a, b) => a - b);
const median = Math.round((times[Math.floor(BATCHES / 2)] as number) * 1000) / 1000;
const nodes = legVia(tables, from, via, to).nodes.length;
console.log(
  JSON.stringify({ site: "A", via: via.length, nodes, legsPerBatch: PER_BATCH, median_ms: median }),
);

if (values.baseline !== undefined) {
  const base = (JSON.parse(readFileSync(values.baseline, "utf8")) as { median_ms: number | null })
    .median_ms;
  if (base !== null && median > SLOWER_THAN * base) {
    console.log(`median ${median} ms is over ${SLOWER_THAN} × the baseline ${base} ms`);
    process.exit(1);
  }
}
