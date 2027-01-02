# ADR-0063: POI progress derived from evidence

- **Status:** Accepted
- **Date:** 2027-01-02
- **Decision log:** — (refines D-06 and D-24; records decisions of its own, listed below)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-18b](../designs/F-18b-poi-progress.md) (F18b-D2, D3, D4, D11, D15)

## Context

A run dispatched from the route planner ([ADR-0062](0062-mission-delivery-behind-the-shim.md)) has a
mission status but no outcome per point of interest (POI). CLAUDE.md §11 names the POI states
(Pending → Captured → Uploaded → Analysed → Reviewed, or Skipped with a reason), and rule 6 says a
robot never drops a POI without recording a skip and its reason.

Today's only movement signal is the shim's "waypoint reached" event. It fires on the nav stack's
mission-step count, not on waypoints reached (`docs/inputs/edge-navigation/proto/robot_navigator.proto`),
so a "reached" built on it would be wrong. The evidence the platform does check end to end is what
robots upload ([ADR-0005](0005-chunked-upload-integrity-chain.md)):
- manifest entries, which record what was captured and skipped, with reasons;
- verified captures;
- the run's `data_status`, which says when all files are accounted for.

## Decision

1. **A stop's state is worked out on read, never stored.** One pure fold
   (`packages/shared/src/missions/progress.ts`) turns a run's facts into one row per stop of its route
   version. The facts are its captures, its manifest skips, its mission status and reason, its
   `data_status`, its agent kind and whether any manifest was accepted. The fold uses no clock and no
   I/O, so the same facts give the same rows in any order of arrival, including a capture uploaded after
   the run ended. `ingest` and the POI-link sweep gain no writes.
2. **The truth table** (the design's §4). The first rule that applies wins:
   1. some capture still listed: **Captured** (uploading n of m, or "will not arrive" when the run is
      `abandoned`);
   2. every kept capture verified: **Uploaded**;
   3. every capture lost: **Captures lost**;
   4. a robot skip: **Skipped**, with the robot's reason;
   5. the run has not ended: **Pending**;
   6. a run that never started (delivery or command expired or refused): **Not started**;
   7. an ended shim run that sent no manifest: **On robot** (uploads not supported yet, F-34);
   8. files still owed: **Pending**, with a run-level "No report since";
   9. `abandoned`: **Progress unknown**;
   10. every file accounted for, and the run ended unobserved (`robot_idle`, `robot_on_other_run`):
       **Progress unknown**;
   11. every file accounted for, and the run aborted or failed: **Not captured**;
   12. every file accounted for, and the run completed with nothing for this stop: **Progress unknown**.

   The `mission_status` and `data_status` value sets are closed by database checks, so the table is
   exhaustive.
3. **Rule 6 holds on the platform.** Skipped comes only from the robot's own record, a manifest skipped
   entry. The platform's verdicts drawn from missing evidence (Not started, Not captured, Progress
   unknown) say why, and are never called Skipped.
4. **Evidence shows as it arrives.** Captured and Uploaded appear as soon as `ingest` records them.
   Only verdicts drawn from missing evidence wait for the F-12 gate; Not started, On robot and the
   abandoned case need no wait.
5. **References resolve through the run's own stops.** The manifest's `poi:<uuid>`, `node:<n>` and
   `node:<graph id>:<n>` are parsed by one TypeScript parser (`packages/shared/src/manifest/poi-ref.ts`).
   It follows the POI-link sweep's SQL grammar and is checked against the same shared table of examples.
   - A reference is matched against the run's own route stops, never against `app.poi_links` or the
     robot's handover version.
   - Node names are not matched here, though the sweep matches them. For such a capture, the captures
     list and the run page can differ.
   - References that match no stop are listed on the run, never dropped.
   - Node matching depends on F-15b's rule of one POI per node (F15b-R3). If that rule is dropped, a node
     that matches several stops resolves as unmatched, and this decision is revisited.
6. **On robot is narrowed** to ended shim runs with no manifest accepted, so shim robots that upload after
   F-34 fall through it with no change. The run keeps the agent kind its robot had at dispatch (Hello's
   `agent_kind`, stored on presence).

## Consequences

- No writer, backfill or per-POI table; one run's read is bounded by its stops and F-12's file limit.
- Old runs are shown under the rules as they stand now. This ADR is amended with each change to the
  table, and tests pin the table.
- A run whose robot never uploads stays Pending with a waiting notice until Close run (F-18c).
- Movement progress ("reached", the robot's current POI) waits for the native agent (F-33), which is
  designed to report per-waypoint outcomes.

## Alternatives

See the design's "Alternatives Considered":
- "Reached" as a state;
- the full first scope;
- inferring Skipped at run end;
- storing POI states;
- using `poi_links`;
- new robot events now.
