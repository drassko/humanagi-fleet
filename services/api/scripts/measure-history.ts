// The history read's measurement (F-14b plan items 16 and 17). Dev only; never
// part of an install. Synthetic data (CLAUDE.md §5.2): robots walking fixture
// site A's real graph (input 5) at a made-up speed, with made-up stops, gaps,
// state changes, events and commands.
//
//   measure-history.ts load --robots <id,…> [--end <ISO>] [--hours 24]
//     On the host. Loads `hours` of 1 Hz samples ending at `end` (default: the
//     current hour's start) for each robot, with 412 state rows, 470 events and
//     20 commands per robot per hour, and one sample per robot per day for the
//     89 days before, so every daily chunk exists. Rows go in as the superuser
//     through `docker exec humanagi-postgres-1 psql` (COPY and generate_series),
//     so no password passes through here. A site without a Map gets a synthetic
//     one. Robots that already have samples in the period are left as they are.
//
//   measure-history.ts read --tenant <id> --site <id> --robots <id,…> --from <ISO> --to <ISO> [--runs 5] [--part main|events|all]
//     In the dev-fleet container (internal network, the api's login). Runs the
//     route's read in a tenant transaction as the route does, `runs` times, and
//     prints one JSON line per run: server time, response bytes and counts.
//     `--part` (default main) picks the read: `/history` (main), `/history/events`
//     (events), or both in one, as before F14b-R4's fallback (all).
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { syntheticWalk } from "@humanagi/shared/history/fixtures";

const CONTAINER = process.env["POSTGRES_CONTAINER"] ?? "humanagi-postgres-1";
const PSQL = 'psql -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -q -At';
const HOUR_MS = 3_600_000;
/** Per robot per hour (F-45's and F-46's build notes; F-14b Technical Plan §4). */
const STATES_PER_HOUR = 412;
const EVENTS_PER_HOUR = 470;
const COMMANDS_PER_HOUR = 20;

const uuid = /^[0-9a-f-]{36}$/i;
const ids = (v: string | undefined): string[] => {
  const out = (v ?? "").split(",").filter((s) => s !== "");
  if (out.length === 0 || !out.every((s) => uuid.test(s))) throw new Error("--robots: robot IDs");
  return out;
};

/** One SQL statement as the superuser; answers its rows, tab-separated. */
function sql(statement: string): string {
  return execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", PSQL], {
    input: statement,
    encoding: "utf8",
  }).trim();
}

/** A COPY … FROM STDIN as the superuser, fed `lines`. */
function copy(statement: string, lines: Iterable<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", CONTAINER, "sh", "-c", PSQL], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`COPY exited with ${code}`)),
    );
    const it = lines[Symbol.iterator]();
    child.stdin.write(`${statement} FROM STDIN;\n`);
    const pump = () => {
      for (;;) {
        const next = it.next();
        if (next.done === true) {
          child.stdin.end("\\.\n");
          return;
        }
        if (!child.stdin.write(`${next.value}\n`)) {
          child.stdin.once("drain", pump);
          return;
        }
      }
    };
    pump();
  });
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function load(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      robots: { type: "string" },
      end: { type: "string" },
      hours: { type: "string" },
    },
  });
  const robots = ids(values.robots);
  const endMs =
    values.end !== undefined ? Date.parse(values.end) : Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const hours = Number(values.hours ?? "24");
  const fromMs = endMs - hours * HOUR_MS;
  const from = new Date(fromMs).toISOString();
  const end = new Date(endMs).toISOString();

  const first = robots[0] ?? "";
  const [tenantId, siteId] = sql(
    `SELECT tenant_id, site_id FROM app.robots WHERE id = ${lit(first)}`,
  ).split("|");
  if (tenantId === undefined || siteId === undefined || siteId === "")
    throw new Error(`robot ${first} not found, or not at a site`);
  const person = sql(
    `SELECT person_id FROM app.memberships WHERE tenant_id = ${lit(tenantId)} ORDER BY created_at LIMIT 1`,
  );
  if (person === "") throw new Error("the tenant has no member to name as creator");

  // A synthetic Map, current for 30 days, unless the site has one (e.g. site A, imported).
  let mapId = sql(
    `SELECT map_id FROM app.site_map_periods WHERE site_id = ${lit(siteId)} ORDER BY current_from DESC LIMIT 1`,
  );
  if (mapId === "") {
    mapId = randomUUID();
    const random32 = "decode(md5(random()::text) || md5(random()::text), 'hex')";
    sql(`BEGIN;
      INSERT INTO app.maps (id, tenant_id, site_id, import_id, created_by, robot_map_name)
        VALUES (${lit(mapId)}, ${lit(tenantId)}, ${lit(siteId)}, gen_random_uuid(), ${lit(person)}, 'Measurement (synthetic)');
      INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256, point_count, bounds, pcd_header)
        VALUES (${lit(tenantId)}, ${lit(mapId)}, 'k', 'measure.pcd', 1, ${random32}, 1, '{}', '{}');
      WITH v AS (
        INSERT INTO app.map_versions (tenant_id, site_id, map_id, base_id, number, origin, graph_file_name,
          graph_file_key, graph_file_sha256, graph_header, created_by, created_at)
        VALUES (${lit(tenantId)}, ${lit(siteId)}, ${lit(mapId)},
          (SELECT id FROM app.map_bases WHERE map_id = ${lit(mapId)}),
          coalesce((SELECT max(number) FROM app.map_versions WHERE site_id = ${lit(siteId)}), 0) + 1,
          'import', 'measure.json', 'k', ${random32}, '{}', ${lit(person)}, now() - interval '30 days')
        RETURNING id, number
      ), p AS (
        INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
        SELECT ${lit(tenantId)}, ${lit(siteId)}, ${lit(mapId)}, id, number, now() - interval '30 days' FROM v
      )
      UPDATE app.maps SET current_version_id = (SELECT id FROM v) WHERE id = ${lit(mapId)};
      -- The site's current Map, which the console's maps read names (as an import's publish does).
      INSERT INTO app.site_maps (tenant_id, site_id, current_map_id, next_version)
      SELECT ${lit(tenantId)}, ${lit(siteId)}, ${lit(mapId)}, max(number) + 1
      FROM app.map_versions WHERE site_id = ${lit(siteId)}
      ON CONFLICT (tenant_id, site_id) DO UPDATE
        SET current_map_id = EXCLUDED.current_map_id, next_version = EXCLUDED.next_version;
      COMMIT;`);
    console.log(`measure-history: synthetic Map ${mapId} at site ${siteId}`);
  }

  for (const [r, robotId] of robots.entries()) {
    const has = sql(
      `SELECT count(*) FROM (SELECT 1 FROM app.telemetry_samples WHERE robot_id = ${lit(robotId)}
         AND time >= ${lit(from)} AND time < ${lit(end)} LIMIT 1) s`,
    );
    if (has !== "0") {
      console.log(`measure-history: ${robotId} already has samples in the period; left as it is`);
      continue;
    }
    // Stops of 30 s to 15 min (3 an hour) and gaps of 1 to 10 min (1 an hour).
    const stopsMs = Array.from({ length: hours * 3 }, (_, k) => 30_000 + ((k * 7919) % 870) * 1000);
    const gapsMs = Array.from({ length: hours }, (_, k) => 60_000 + ((k * 104_729) % 540) * 1000);
    const walk = syntheticWalk(100 + r, {
      robotIds: [robotId],
      fromMs,
      toMs: endMs,
      stopsMs,
      gapsMs,
      jitterM: 0.03,
      rateHz: 1,
      mapId,
    }).get(robotId);
    if (walk === undefined) throw new Error("no walk");
    function* rows(points: NonNullable<typeof walk>) {
      for (const p of points)
        yield [
          tenantId,
          robotId,
          siteId,
          new Date(p.t).toISOString(),
          "map",
          p.x,
          p.y,
          p.h ?? 0,
          0,
          0.9,
        ].join("\t");
    }
    await copy(
      `COPY app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m,
         heading_rad, map_version, confidence)`,
      rows(walk),
    );
    const t = lit(tenantId);
    const rb = lit(robotId);
    const st = lit(siteId);
    sql(`BEGIN;
      INSERT INTO app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m,
        heading_rad, map_version, confidence)
      SELECT ${t}, ${rb}, ${st}, ${lit(from)}::timestamptz - make_interval(days => d), 'map', 0, 0, 0, 0, 0.9
      FROM generate_series(1, 89) d;
      -- A drawn field (activity, paused) changes on every 20th row; the rows between
      -- record waypoint progress only, which starts no new span.
      INSERT INTO app.robot_state_changes (tenant_id, robot_id, time, connected, site_id, activity,
        paused, manual_run, progress_reached, progress_total, changed, gap_before)
      SELECT ${t}, ${rb}, ${lit(from)}::timestamptz + make_interval(secs => i * 3600.0 / ${STATES_PER_HOUR}),
        true, ${st}, (ARRAY['navigating','inspecting','navigating','idle'])[(i / 20) % 4 + 1],
        (i / 20) % 4 = 2, false, i % 20, 20,
        CASE WHEN i % 20 = 0 THEN '{activity,paused,progress}' ELSE '{progress}' END::text[], false
      FROM generate_series(0, ${hours * STATES_PER_HOUR - 1}) i;
      INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time, received_at, received_seq,
        from_previous_boot, event_id, type, node_id, node_name, gap_before)
      SELECT ${t}, ${rb}, ${st}, ts, ts, i, false, gen_random_uuid()::text,
        (ARRAY['waypoint_reached','capture_done','waypoint_reached','mission_started','mission_finished'])[i % 5 + 1],
        i % 50, 'node ' || (i % 50), false
      FROM generate_series(0, ${hours * EVENTS_PER_HOUR - 1}) i,
        LATERAL (SELECT ${lit(from)}::timestamptz + make_interval(secs => i * 3600.0 / ${EVENTS_PER_HOUR}) AS ts) x;
      INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms, expires_at,
        requested_seq, request_hash, issued_by, correlation_id, state, created_at, answered_at)
      SELECT ${t}, gen_random_uuid(), ${rb}, (ARRAY['pause','resume'])[i % 2 + 1], '\\x0a00'::bytea, ts, 10000,
        ts + interval '10 seconds', 1, decode(md5(random()::text) || md5(random()::text), 'hex'),
        ${lit(person)}, 'measure', 'completed', ts, ts + interval '1 second'
      FROM generate_series(0, ${hours * COMMANDS_PER_HOUR - 1}) i,
        LATERAL (SELECT ${lit(from)}::timestamptz + make_interval(secs => i * 3600.0 / ${COMMANDS_PER_HOUR}) AS ts) x;
      COMMIT;`);
    console.log(`measure-history: ${robotId}: ${walk.length} samples, ${from} to ${end}`);
  }
  sql("ANALYZE app.telemetry_samples; ANALYZE app.robot_state_changes; ANALYZE app.robot_events;");
  console.log(JSON.stringify({ tenantId, siteId, mapId, from, end }));
}

async function read(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      tenant: { type: "string" },
      site: { type: "string" },
      robots: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      runs: { type: "string" },
      part: { type: "string" },
    },
  });
  // Loaded here, so `load` runs on the host without the api's database modules.
  const { createDb } = await import("../src/db/index.js");
  const { readHistory } = await import("../src/routes/history.js");
  const { dbConfig } = await import("../test/db/support/connections.js");
  const tenantId = values.tenant ?? "";
  const siteId = values.site ?? "";
  const robots = ids(values.robots);
  const from = new Date(values.from ?? "");
  const to = new Date(values.to ?? "");
  const part = values.part ?? "main";
  if (part !== "main" && part !== "events" && part !== "all")
    throw new Error("--part: main, events or all");
  const db = createDb(dbConfig("humanagi_api"), { max: 2 });
  try {
    for (let run = 0; run < Number(values.runs ?? "5"); run++) {
      const started = performance.now();
      const result = await db.tx(
        { tenantId, requestId: `measure-history-${randomUUID()}`, actor: { kind: "system" } },
        (q) => readHistory(q, siteId, robots, from, to, part),
      );
      const bytes = Buffer.byteLength(JSON.stringify(result.history));
      const ms = Math.round(performance.now() - started);
      console.log(JSON.stringify({ part, run, ms, bytes, ...result.counts }));
    }
  } finally {
    await db.close();
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "load") await load(rest);
else if (mode === "read") await read(rest);
else {
  console.error("measure-history.ts load … | read … (see the header)");
  process.exit(2);
}
