# F-10 Fleet overview and robot dashboard

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-18; CI green; drift report findings fixed; claude.ai originals updated). Approved 2026-12-18. Drafted after the brainstorm; `/egm:egm-review` round 1 (Stages 5–9) resolved, with the author's decisions recorded in "Review decisions"; a Stage 9 re-audit (round 2) resolved with 14 further fixes.
*   **Date:** 2026-12-18
*   **Amended by F-11 (2026-12-19):** a site reload also reloads every robot's state and sensor kit, and the robot page's own fleet row, not only the fleet query (Technical Plan §4). The fleet's per-card rows are left to the fleet read, which fills them. A robot page whose subscription was confirmed after an event had otherwise kept the old state until the next event.
*   **Backlog item:** F-10 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   UC-01: see the fleet (every robot's status, battery, connectivity and top alarm; the alarm comes with F-22);
    *   UC-02, partly: a robot dashboard. Mission progress against a route comes with F-18, captures with F-12 and F-20, sensors with F-11, and the live map with F-14;
    *   UC-04, partly: send a robot back with End mission (pause, resume and skip POI come with F-18);
    *   UC-05: a stop request, clearly labelled as not an emergency stop;
    *   UC-06: recover a robot from a latched error (confirm the area is safe, reset, audit entry);
    *   screens 01 and 02 ([`docs/screens/`](../screens/README.md));
    *   NFR-02 (robot status on screen within 5 s of the robot reporting it), measured end to end in the console; F-08 measured only the link side;
    *   decisions:
        *   D-06: commands with ID, expiry and acknowledgement; Stop is a software stop request;
        *   D-11: live events;
        *   D-16: inspection review in the console;
        *   D-38: console components on the design system.
*   **ADRs relied on or amended:**
    *   relied on: [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md), [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md), [ADR-0044](../adr/0044-shared-database-package.md), [ADR-0045](../adr/0045-robot-link-database-outage.md);
    *   amended: [ADR-0011](../adr/0011-live-events-listen-notify.md) (a dated note: `api` does not listen on the position channel until F-14).

    No new ADR: the changes refine D-06, D-11 and ADR-0011 rather than change them.
*   **Sibling designs:** [F-01](F-01-design-system.md), [F-02](F-02-console-shell.md), [F-07](F-07-robot-registration.md), [F-08](F-08-robot-link.md), [F-09](F-09-live-events.md), [F-41](F-41-robot-shim.md)
*   **Rules:** "rule N" means the numbered non-negotiable rules in [CLAUDE.md §2](../../CLAUDE.md):
    *   3: Stop is a software stop request, with the mandatory hint, and press-and-hold or a confirm step;
    *   4: commands carry an ID, an expiry and a revision;
    *   7: resetting after a critical error needs an operator to confirm the area is safe, and is audited;
    *   8: tenant data behind row-level security;
    *   15: no secrets in logs; with CLAUDE.md §5.3 ("never secrets or personal data"), it governs how robot-written text is logged;
    *   21–23: design tokens only; status colours always with their icon and word; themes never mixed.

--------------------------------------------------------------------------------

## Overview

The console's single job, as CLAUDE.md §20 puts it: an operator must know, at a glance from across a control room, which robot needs them and why. F-10 builds the two screens that do this:
- **Screen 01, the fleet overview.** Every robot on every site the person may see, as cards sorted by attention, with KPI tiles and an open-alarms panel.
- **Screen 02, the robot dashboard.** One robot's state, its current run, and a command bar with End mission, Stop and Reset.

Both screens come in the dark and the light theme.

**What is live from the link.** F-10 shows what robots already report through `robot-link` (F-08):
- status (all nine statuses);
- battery, and the connection's type and signal;
- the current run, with waypoint progress;
- a latched error with its reason;
- the answers to commands.

**What waits for later items.** Many panels on the reference screens show data the platform does not have yet:
- the map;
- points of interest;
- captures;
- alarms;
- the sensor platform;
- missions.

F-10 builds their layout and shows a labelled empty state. Replacing that empty state is an acceptance criterion of the item that brings the data. No panel shows invented data.

**The robots F-10 serves are the ones that speak v1 today:**
- field robots behind the F-41 shim;
- simulated robots (`robot-sim`) in development and CI.

For development, F-10 adds a dev fleet: simulated robots registered in a dev tenant and started with `pnpm dev:fleet`, after `pnpm dev`, in every status.

**To make this possible, F-10 extends F-08 in four places:**
- more fields stored with each robot's live status;
- a fleet read for everyone who may view the fleet;
- `api` stops listening for position events until the live map (F-14) needs them;
- a correction in the shim's error reason.

## Terms

- **v1:** the robot protocol `humanagi.robot.v1`. Shim-connected robots and `robot-sim` robots speak it; nothing else does yet.
- **Presence:** the row F-08 keeps per robot in `app.robot_presence`: connected or not, the lease, activity, run, error (with its time, `error_since`), battery, link. Only `robot-link` writes it.
- **Presence v2:** the presence row with the columns F-10 adds (Technical Plan §2).
- **Online, Offline:** a robot is online while it is connected and its lease is current. The lease is 60 s, renewed every 30 s (F-08 §4). Offline is the ninth status, shown with the time since the robot was last seen.
  - When a robot's link drops, `robot-link` closes its stream once the gRPC keepalive fails: pings every 10 s with a 5 s timeout (F-08 §6), so within 20 s, half-open connections included. It then writes the robot disconnected and publishes `robot.state`.
  - When `robot-link` itself stops, nothing is written; the lease runs out, and the console shows Offline within 65 s.
- **The nine statuses:** Idle, Charging, Inspecting, Guiding, Navigating, Paused, Error, Maintenance (eight activities the robot reports) and Offline (from the lease) (CLAUDE.md §20.4).
- **Run, mission:** a run is what the robot reports it is executing (`MissionRef`, with waypoint progress), started by hand or dispatched. A mission, as a platform object with POIs, comes with F-18. On screen, F-10 calls a run "mission" ("Current mission", "No mission running"), as an operator would.
- **Latched error:** an error the robot holds until someone resets it. On today's robots every stop request latches one (`COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR`), as do faults. Each latched error has an `error_id`.
- **Verbs and buttons:** protocol verbs are written in lower case (`end mission`, `stop request`, `reset`); the console's buttons are capitalised (End mission, Stop, Reset).
- **Offered verbs:** the verbs F-10's console offers: `end mission`, `stop request` and `reset`. F-18 adds `dispatch`, `pause`, `resume` and `skip POI`.
- **Supported verbs:** the verbs a robot declares in `Hello` when it connects, each with its effect, fixed for the connection. A verb the robot does not support is hidden. Stop is the exception: it is always shown (Goal 4).
- **Allowed verbs:** the verbs a robot accepts in its current state, from each `StateSnapshot`. A verb that is supported but not allowed now is shown disabled, with the reason. Stop is the exception: it is always enabled.
- **Effect:** what a verb does on this robot, as the robot declares it in `Hello`, written with its full name (for example `COMMAND_EFFECT_RETURNS_TO_MISSION_HOME`). Labels and warnings are worded from it.
- **Operator:** in this design, anyone who holds `robots.command` at the robot's site (tenant admins, site managers and operators, CLAUDE.md §6). Everyone who holds `fleet.view` there may view the robot; every tenant role holds `fleet.view` (CLAUDE.md §6).
- **Tenant authority, platform session:** F-31's terms. A console session acts either in a tenant (tenant authority) or on the platform as super admin (platform session); tenant routes refuse a platform session.
- **Command outcome:** what happened to a command, as the server records it: queued, accepted, rejected with a reason, completed, or expired unconfirmed. The sending tab also shows its request's own result: 503 (not queued), 429 (rate limited) or a network error.
- **Empty state:** a panel with no data yet. It says what will appear there, in words an operator understands, and shows no invented values.
- **Dev fleet:** simulated robots registered in a dev tenant and connected to the dev stack's `robot-link`, started with `pnpm dev:fleet`. Never part of an install.
- **Inputs:** the team-provided material listed in `docs/inputs/README.md`, by number: input 5 is a real map, input 9 a POI list, input 11 the robot product images awaiting Unitree's permission.

## The Problem

**Today an operator has no screen that shows the fleet.**
- F-07's Robots page is an admin list: registration, certificates and enrollment. It needs `robots.manage`, so operators and viewers cannot open it, and it shows no live state.
- F-08 stores each robot's presence and offers a state read for one robot at a time. Nothing lists the fleet with its state.
- The commands F-08 built have no buttons.

So a robot that stops in error, loses its link or runs low on battery is visible only in the database and the logs.

**The data that does exist is not yet enough for the screens.**
- **What a robot can do:** the console cannot tell what a robot will accept. A shim robot supports dispatch, end mission, stop request and reset; a `robot-sim` robot supports all seven verbs; and each status update lists the verbs allowed in the current state. `robot-link` stores none of this, so a console would offer buttons the robot then refuses.
- **What presence lacks:** the error's reason and message, maintenance, charging and waypoint progress. Without them a card cannot say why a robot needs attention.
- **Position events:** they already reach every console. `api` listens on the position channel, and the live hub forwards every event of a subscribed site. At F-08's default of one position a second, that is one message per robot per second for each console, and no screen uses them before F-14.
- **Liveness:** presence's lease is renewed every 30 s without an event, so a console that waits for events cannot tell a quiet, healthy robot from one whose link service has stopped.

**Stop and Reset need more than a button.**
- **Stop needs its actual outcome shown.** It is safety-related, and a stop request can wait in the queue while a robot is out of coverage, expire unconfirmed, or fail to be queued at all (503). An operator who sees a pressed button and no outcome may believe a robot stopped when it did not.
- **Reset needs a confirmation tied to one error.** It clears a latched error after the operator confirms the area is safe (rule 7). A confirmation given for one error must not carry over to another.

**Development has no fleet to look at.** `robot-sim` can run simulated robots, but nothing registers them in a dev tenant, and most of the nine statuses cannot be set. The screens cannot be compared with the reference designs without robots in every state.

## Goals

Each goal names how it is measured; every measure has a test in the plan.

1. **A person sees every robot they may see, sorted by who needs them.**
   - **What screen 01 shows:**
     - a card for every robot on every site where the person holds `fleet.view`, across the tenant, with a site selector to narrow it;
     - on each card: the status (one of nine, with its icon and word), battery, connection, the current run with waypoint progress, and the latched error's reason;
     - tabs: All, Needs attention, Inspection, Meet & Greet.
   - **Needs attention:** Error, Offline, or a robot showing the "send a new stop" prompt (Goal 5). Open alarms join with F-22.
   - **Order:** Error and robots with the stop prompt first, then Offline, then everything else by name.
   - **Measure:** component tests of the order and counts (`attention.ts`, `FleetPage`), in both themes, and the scene review of Goal 8.
2. **Robot status reaches the screen within 5 s (NFR-02).**
   - A change the robot reports (activity, run, error, battery) is shown on screen 01 and screen 02 within 5 s of the robot sending it.
   - **Measure:** an end-to-end test on the real stack: a dev-fleet robot changes state at a recorded time, and the test waits for the card to change. It passes when the 95th percentile of 20 changes is 5 s or less, with one rerun allowed on a shared CI runner.
3. **Offline shows within 20 s of a robot's link dropping, and within 65 s of `robot-link` stopping; a healthy robot never shows Offline.**
   - The 20 s comes from F-08's keepalive, the 65 s from the 60 s lease (Terms).
   - The console keeps every robot's lease fresh by re-reading the fleet every 20 s, under the 30 s renewal interval (Technical Plan §4).
   - **Measure:** three end-to-end tests: one cuts a robot's connection; one stops `robot-link`; one keeps a robot connected and unchanged for 120 s and checks it stays online.
4. **The command bar offers only what the robot will accept, and Stop is always there.**
   - **The gates, in order:**
     1. a person without `robots.command` at the robot's site sees no command bar;
     2. verbs the console does not offer are hidden;
     3. verbs the robot does not support are hidden;
     4. verbs not allowed in the current state are disabled, with the reason ("Robot offline", "No mission running", "No error to reset").

     Stop is the exception to gates 3 and 4: it is always shown and enabled for holders of `robots.command`, whatever the robot declares, with the mandatory hint and press-and-hold (rule 3).
   - **End mission's label** comes from the effect the robot declares, for example "Return to mission home".
   - **Measure:** component tests for each gate, with robots that support all verbs, some verbs, or have not reported yet.
5. **Every command's outcome is shown as the server records it, to everyone.**
   - End mission, Stop and Reset show their latest command's outcome on screen 02, read from the server and updated live, so a reload, a second tab or a second operator sees the same. The wording comes from Technical Plan §5's two tables:
     - **the server-state table, the same for everyone:** waiting for the robot, accepted, completed, rejected with the reason, expired without confirmation;
     - **the sending tab's banner:** not sent (503), with a retry of the same command ID; too many requests (429); a network error.
   - **A new stop:** when a robot reconnects still running after its stop request expired, the console asks every operator to send a new stop.
   - **Lifetimes:** Stop is sent with a 30 s lifetime, End mission and Reset with 10 s.
   - **Measure:** component tests of both tables and of the prompt; end-to-end tests of stop, end mission and reset on a `robot-sim` robot, including offline, expired, the reconnect prompt and a second session; the same three commands through the shim on the host.
6. **A reset clears only the error the operator confirmed.**
   - The confirmation ("I confirm the area around Q-07 is safe") is a checkbox bound to the latched error on screen: it is cleared when the `error_id` changes, or when the robot goes offline or reconnects.
   - The reset is sent for that error; a robot that now holds a different error refuses it, and the screen shows the new error.
   - Reset is disabled while the robot is offline.
   - Every operator may reset; the audit entry records the confirming person and, from the server, the error's reason and time (rule 7).
   - **Measure:** component tests of the confirmation's life, and the end-to-end reset after a stop in `commands.spec.ts`.
7. **Screen 01 stays within 5 s with 50 robots, without re-reading every robot on every change.**
   - With 50 dev-fleet robots, 10 of them running, the page keeps every card within Goal 2's 5 s.
   - **Request budget, over 60 s:**
     - one fleet read at load, and one per burst of subscribes or resyncs;
     - one fleet read every 20 s while the page is visible;
     - otherwise only single-robot reads, at most one per `robot.state` or command event for that robot, after a 250 ms debounce.
   - **Measure:** an end-to-end test that counts requests.
8. **Every status can be shown for the screen review.**
   - **Storybook:** the components show all nine statuses in both themes, from synthetic seed data, checked with axe.
   - **The dev fleet:** its static scene starts robots in all nine statuses on real cards, so a person can compare both screens with `docs/screens/01-*` and `02-*` in both themes. The review is recorded in the PR.
   - **Measure:** the Storybook tests, and a scene test that sees every status.
9. **Positions stay out of the console until the live map.**
   - `api` does not listen on the position channel, so no `robot.pose` reaches a console, and no F-10 screen reads a position.
   - **Measure:** a test that `api`'s live bus does not listen on `hf_live_pose`.

## Non-Goals

- **Positions anywhere in the console,** and per-page position subscriptions. F-14 brings the map and subscribes to positions where it shows them.
- **Dispatch, Pause, Resume and Skip POI** (F-18), and a "Return to dock" command, which v1 does not have.
- **Data that belongs to later items:**
  - the map and its route (F-13, F-14);
  - points of interest (F-15);
  - captures (F-12, F-20);
  - alarms and their KPI tile (F-22);
  - the sensor platform (F-11);
  - missions, upcoming missions and their KPI tiles (F-18).

  F-10 builds their panels and empty states only.
- **Screens 03–07** (F-14, F-17, F-23, F-27, F-28).
- **Invented data in the product console.** Synthetic seed data is used only in Storybook stories and tests, under the fixture policy (CLAUDE.md §5.2).
- **Robot product images in the robot-model catalogue.** Since build phase 6 RobotCard shows Unitree's images by model code, bundled with the design system (see the build notes); storing them with the model in the catalogue (F-07), and Unitree's permission (input 11), remain open.
- **Shim robots in the dev fleet.** The shim is covered by a test against the real `robot-link` instead.
- **A scripted dev fleet:** scene loops (repeated runs, pauses, offline periods) and a control channel to change robots while they run. These become a later backlog item; F-10's dev fleet starts robots in fixed states.
- **A new protocol field or reason.** The shim's stop reason is fixed inside the shim.

## Departure from the backlog

- **"The command bar sends only commands robot-link already supports (Stop, End mission); Pause, Resume and Skip POI are hidden until F-18."** F-08 built all seven verbs. F-10 offers End mission, Stop and Reset, the three the shim supports besides dispatch. Pause, Resume and Skip POI stay with F-18, as the backlog says, and F-18's line is reworded to "adds them to the offered verbs".
- **"Mission progress … show their empty states."** F-10 shows live waypoint progress from the robot's own run (waypoint 4 of 9), because robots already report it. Progress against a dispatched route with POIs (POI 11 of 18) stays with F-18.
- **"Return to dock" on screen 02.** No v1 verb promises it. End mission's label comes from the effect the robot declares.
- **"Wires the console's live client; the Robots page refreshes on `robot.certificate.changed`."** Kept. F-10 also stops `api` listening for positions, which replaces the per-page subscriptions F-08 deferred to F-10; they move to F-14.
- **"Recovery from critical error."** Every latched error, including the one each stop latches, goes through the same reset. Rule 7's confirmation applies to all of them.
- **StopButton.** F-01 assigned it to F-18; F-10 builds it, because F-10's command bar needs it.
- **D-38.** Added to "Implements": F-10 adds console components under it.

## Review decisions

The author's decisions in `/egm:egm-review` round 1 (2026-12-18), recorded so a later reader sees why the design takes these shapes:
1. **Refresh and liveness:** cards keyed by robot, in the fleet row's shape, and a fleet re-read every 20 s (Technical Plan §4).
2. **The shim command test** runs on the host, sending commands through Nginx (Technical Plan §13).
3. **The dev fleet** is narrowed to fixed starting states; the scripted fleet becomes a later item.
4. **Reset** is a command-bar verb, disabled with "No error to reset"; its confirmation sits in the error panel.
5. **The progress rate limit** is dropped: progress is written like any other change.
6. **The dev fleet** registers robots the way F-07's enrollment does, audited.
7. **Guiding** is a real guided run in `robot-sim`.

## Open Questions

- **The agent's emergency stop in the field.** Can a field robot enter the agent's `EMERGENCY_STOP` state without a platform stop, for example from its own E-stop button? Either answer leaves the shim fix correct: it reports "stop request" only when it handed the agent a stop shortly before the latch. The answer changes only how often F-10 shows "other" for that state.

## Critical User Journeys (CUJs)

### CUJ 1: An operator finds the robot that needs them

*   **Given:** an operator holds `fleet.view` on two sites; 9 robots are registered across them. Q-04 is in error, Q-02 dropped off Wi-Fi 12 minutes ago, 5 are working (inspecting, guiding or navigating), and Q-05 is charging.
*   **When:** the operator opens the Fleet page (screen 01).
*   **Then:**
    *   the page shows "All sites · 2" and 9 cards: Q-04 first (Error, with its reason), Q-02 second (Offline · 12 min), then the rest by name;
    *   the KPI tile "Robots working" shows "5 / 9 · 1 charging · 1 offline"; the "Open alarms", "Missions today" and "POIs inspected today" tiles show their empty states;
    *   the "Needs attention" tab counts 2;
    *   when Q-07 starts a run, its card changes to Inspecting with "waypoint 1 of 9" within 5 s, and only Q-07's row is read again.

### CUJ 2: An operator stops a robot that is out of coverage

*   **Given:** Q-07 is inspecting and has just lost its Wi-Fi; the console still shows it online, because `robot-link` has not yet closed its stream.
*   **When:** the operator holds "Stop Q-07" for 600 ms on screen 02.
*   **Then:**
    *   `api` queues a stop request with a 30 s lifetime and answers 202; under the mandatory hint the outcome reads "Sent · waiting for Q-07";
    *   within 20 s of the link dropping, Q-07 shows Offline, and the outcome reads "Waiting for Q-07 · expires 10:42:31";
    *   if Q-07 reconnects within the 30 s, `robot-link` delivers the stop; the outcome reads "Accepted by Q-07", then "Stopped · Q-07 holds an error until someone resets it", and the card shows Error with the reason "Stop request";
    *   if Q-07 stays away, the stop request expires; the outcome reads "Not confirmed: Q-07 did not receive the stop request" on every console that has the page open.

### CUJ 3: A robot comes back still running after an unconfirmed stop

*   **Given:** a stop request for Q-07 expired unconfirmed; no newer stop request exists.
*   **When:** Q-07 reconnects, and its first status after reconnecting says it is still inspecting.
*   **Then:**
    *   screen 02, and Q-07's card on screen 01, show "Q-07 is back and still running. The stop request did not reach it." with a "Send a new stop" action, for every operator; Q-07 counts as needing attention;
    *   "Send a new stop" sends a new stop request with a new command ID (ADR-0041), held for 600 ms like any stop;
    *   the prompt disappears for everyone as soon as any operator sends a new stop, because `robot.command.queued` refreshes Q-07 on every console, or the robot stops for another reason.

### CUJ 4: An operator resets a robot after a stop

*   **Given:** Q-07 holds a latched error after a stop request sent by M. Ristova; the operator holds `robots.command` on its site.
*   **When:** the operator opens screen 02.
*   **Then:**
    *   the error panel shows the latched error: "Stop request", raised 10:42, stopped by M. Ristova, with the robot's own message as secondary text marked "reported by the robot";
    *   the command bar's Reset is enabled; it opens the confirmation in the error panel: the checkbox "I confirm the area around Q-07 is safe" and a Reset button, disabled with "Confirm the area is safe first";
    *   after the box is ticked, Reset sends a reset for that `error_id`, with a 10 s lifetime; `api` writes the audit entry with the confirming person and, from presence, the error's reason and time;
    *   if Q-07 latches a different error before the reset arrives, the robot refuses it (revision mismatch); the outcome reads "A different error is now latched: <reason>" and the box is cleared;
    *   if Q-07 goes offline, the box is cleared and Reset is disabled with "Robot offline".

### CUJ 5: A shim robot's command bar

*   **Given:** robot R-2 runs today's agent behind the F-41 shim; it supports dispatch, end mission, stop request and reset; it is idle with no run and no latched error.
*   **When:** an operator opens R-2's dashboard.
*   **Then:**
    *   the command bar shows three commands: "Return to mission home" (end mission, the effect the shim declares), disabled with "No mission running"; Reset, disabled with "No error to reset"; and Stop, enabled;
    *   Pause, Resume and Skip POI are not shown;
    *   a `robot-sim` robot in the same state shows the same three commands, because F-10 offers no others.

### CUJ 6: `robot-link` stops

*   **Given:** 50 robots are online; an operator has screen 01 open.
*   **When:** `robot-link` stops and stays down.
*   **Then:**
    *   no robot reports anything; no `robot.state` event arrives, and presence's leases are no longer renewed;
    *   each card turns Offline when its lease ends, within 65 s, because the console applies the lease to the `onlineUntil` from its last fleet read;
    *   when `robot-link` starts again, the robots reconnect, and their cards return to their reported state within 5 s of each robot's first status.

### CUJ 7: A developer reviews the screens

*   **Given:** a developer has run `pnpm dev`, created a tenant with `pnpm tenant:create`, and signed in.
*   **When:** they run `pnpm dev:fleet -- --tenant "<tenant name>"`.
*   **Then:**
    *   the dev fleet registers its robots on a "Dev fleet" site in that tenant, the way F-07's enrollment does (audited), and starts them with `robot-sim`;
    *   screen 01 shows robots in all nine statuses, including Guiding (a guided run), Maintenance and Offline (a robot registered but never started);
    *   the developer compares both screens with `docs/screens/01-*` and `02-*` in both themes, and records the review in the PR.

## Technical Plan (Architecture)

### 1. Shape

```text
 robot-sim (dev fleet, tests)          F-41 shim (field robots, host test)
      │  v1 over gRPC (unchanged)            │
      ▼                                      ▼
 ┌──────────────────────────── robot-link (F-08) ─────────────────────────────┐
 │ Hello ─► supported verbs + effects ─┐                                       │
 │ StateSnapshot ─► allowed verbs, error reason/message, maintenance,          │
 │                  charging, mission name, progress ─┐                        │
 │                                     ▼              ▼                        │
 │                         writePresence (presence v2) ─► robot.state event    │
 └─────────────────────────────────────────────────────────────────────────────┘
                        │ PostgreSQL: app.robot_presence (v2 columns), app.commands
                        ▼
 ┌─────────────────────────────────── api ─────────────────────────────────────┐
 │ GET /v1/fleet[?siteId | ?robotId]   (new; fleet.view sites; fleet rows)     │
 │ GET /v1/sites/{s}/robots/{r}/state  (presence v2, latest commands)          │
 │ POST/GET …/commands      (F-08; reset audit details from presence)          │
 │ live bus: does not listen on hf_live_pose (until F-14)                      │
 └─────────────────────────────────────────────────────────────────────────────┘
                        │ HTTPS + WebSocket /v1/live
                        ▼
 ┌────────────────────────────────── console ──────────────────────────────────┐
 │ fleet query ◄─ load, subscribe/resync burst, certificate change, every 20 s │
 │ robot rows (keyed by robot ID) ◄─ robot.state, robot.command.* (debounced) │
 │ screen 02: state read ◄─ robot.state, robot.command.*                      │
 │ lease timer (connected, onlineUntil, server time) ─► Offline                │
 └──────────────────────────────────────────────────────────────────────────────┘
```

### 2. Presence v2

A forward-only migration adds nullable columns to `app.robot_presence`. Null means "not reported since F-10 was deployed", which the console treats as unknown; it is not the same as an empty list. Nothing is back-filled: `robot-link` restarts with the deploy, every robot reconnects, and its first `Hello` and snapshot fill the columns.

| Field | Source | Column | Limit | Publishes `robot.state` | In the fleet row | In the state read |
| --- | --- | --- | --- | --- | --- | --- |
| Supported verbs with effects | `Hello.supported_commands` | `supported_commands jsonb`: an array of `{verb, effect}` sorted by verb, lower-case v1 names | 32 entries (proto README) | yes, on change | yes | yes |
| Allowed verbs | `StateSnapshot.allowed_commands` | `allowed_commands text[]`, sorted, lower-case v1 names | 7 values | yes, on change | yes | yes |
| Error reason | `ErrorInfo.reason` | `error_reason text`, lower-case v1 name | enum | yes | yes | yes |
| Error message | `ErrorInfo.message` | `error_message text` | 512 bytes | yes | no (cards show the reason) | yes |
| Reset required | `ErrorInfo.reset_required` | `error_reset_required boolean` | | yes | yes | yes |
| Maintenance reason | `StateSnapshot.maintenance_reason` | `maintenance_reason text` | 256 bytes | yes | yes | yes |
| Charging | `Battery.charging` | `charging boolean` | | yes | yes | yes |
| Mission name | `MissionRef.robot_mission.name` | `mission_name text` | 128 bytes | yes | yes | yes |
| Waypoint progress | `MissionProgress.reached_waypoints`, `total_waypoints` | `progress_reached integer`, `progress_total integer` | | yes | yes | yes |
| Last change | the write itself | `state_changed_at timestamptz` | | n/a | yes | yes |

- **The error's time** is F-08's existing `error_since`, set when an `error_id` first appears; F-10 returns it in both reads.
- **The status** comes from `activity`, as in F-08. The maintenance flag in the snapshot is not used for the status; the reason is shown with it.
- **Values are made valid before they are written,** so one odd report never loses a whole presence write (failed writes are counted and dropped, F-08 §8):
  - progress is clamped (`total` at least 0, `reached` between 0 and `total`);
  - an enum value the robot sends that v1 does not name is stored as null;
  - robot-written text is cut to its byte limit on a UTF-8 character boundary.
- **Comparison:** `snapshotFields` builds the lists in sorted form, and the comparison of two snapshots compares them by value, so an unchanged snapshot writes nothing.
- **Hello:** `Hello` arrives before the stream is ready; the connection keeps the supported verbs, and the first presence write (`connected`) includes them.
- **Progress** is written like any other change: with waypoints several seconds apart, a running robot writes about once per waypoint, which Goal 7's scenario measures.
- **`state_changed_at`** is set by snapshot-driven writes only, not by the 30 s lease renewal. Cards show "Updated N s ago" from it.
- **Robot-written text** (the error message and maintenance reason) is shown as plain text, never logged in full (rule 15, CLAUDE.md §5.3), and never put in a live event.
- F-08's design gets a dated "Amended by F-10" note on its §4 and §8; the RobotPresence row in CLAUDE.md §15 and the architecture document's data model change in the same commit.

### 3. Reads

#### 3.1 The fleet read

`GET /v1/fleet` (new, `api`).

- **Who may call it:** a session with tenant authority. The route declares no capability, because `fleet.view` is granted per site and the path names no site. Inside the tenant transaction it computes the person's sites from their grants (`capabilitiesOf`): every site of the tenant for an all-sites grant that holds `fleet.view`, otherwise the sites whose grant holds `fleet.view`. A person with none gets `403`.
- **Query:**
  - optional `siteId`, which must be one of those sites (`404` otherwise);
  - optional `robotId`, which returns that one robot's row (`404` if the robot is not on one of those sites). The console uses it to refresh one card.
- **Response:** `{ serverTime, sites: [{id, name}], robots: [...], truncated }`. One row per robot that is not retired, enrolled or not:
  - name, model code, role (inspection or guide), and the site: `app.robots.site_id`, which is current even while the robot is disconnected;
  - the presence v2 fields of §2 except the error message, plus `connected`, `onlineUntil`, `connectedAt`, `lastSeenAt` and `errorSince`;
  - the robot's latest stop request: `{commandId, state, issuedAt, expiresAt, issuedBy}`, or null. `issuedBy` is the issuer's display name, read through `app.tenant_people()` (the tenant role cannot read `app.persons`); it is null when the issuer is no longer a member;
  - a registered robot that has never connected has no presence: it reads as not connected, and the card shows Offline with "never connected".
- **Bound:** at most 1,000 robots per read, ordered by name; above that the read sets `truncated: true`, which the page states. F-08 sizes an install at 200 robots.
- **No position.**
- F-07's admin list (`GET /v1/sites/{siteId}/robots`, `robots.manage`) is unchanged.

#### 3.2 The state read

`GET /v1/sites/{siteId}/robots/{robotId}/state` (F-08) gains:
- the presence v2 fields, including the error message;
- `connected`, `onlineUntil`, `connectedAt`, `errorSince` and `serverTime`;
- `latestCommands: {stopRequest, endMission, reset}`, each the command as F-08's command read returns it (`CommandSchema`) plus `issuedBy` (as §3.1), or null.

`pose` stays in the contract for F-14; no F-10 screen reads it. Screen 02 calls it with the site from the robot's fleet row.

Both changes are additive to the OpenAPI document.

### 4. Live updates and liveness

- **Positions:** `api`'s live bus is built with every channel except `hf_live_pose`, so it never receives a position and the hub has none to forward. `robot-link` keeps publishing; F-08's link tests use their own bus and still pass. F-14 restores the channel with per-page position subscriptions. ADR-0011 gets a dated amendment; F-08's risk row "Pose fan-out to every console on a site" and F-09 get dated notes.
- **Wiring:** F-09 built `LiveClient`, but nothing in the console constructs it yet. A `LiveProvider`, mounted inside the signed-in layout, creates one client per signed-in tenant session; it starts on sign-in and stops on sign-out or a tenant switch. Pages call `useWatchSites(siteIds)` and `useLiveStatus()`.
- **Query keys:**
  - `["fleet", siteId | "all"]`: the fleet query. It sits outside the live client's site prefix (`["live", "site", s]`), so a site's subscribe does not reload it.
  - `["fleet-robot", robotId]`: one robot's fleet row. Cards render from it; it is filled from the fleet read and refreshed with `GET /v1/fleet?robotId=`.
  - `["robot-state", robotId]`: screen 02's state read.
- **What refreshes what** (the registry, with a 250 ms debounce per robot in F-10's registry wrapper):
  - `robot.state` → that robot's `fleet-robot` row and, if open, its `robot-state`;
  - `robot.command.queued` and `robot.command.changed` → the same two queries (the latest commands);
  - `robot.certificate.changed` → the fleet query, and F-07's Robots page;
  - a site's `subscribed`, a `resync` or a `revoked` → the fleet query, coalesced into one reload per burst, because the client subscribes sites one at a time. `LiveClient` reports these through a new `onSiteReload(site | null)` option (null for a resync); `LiveProvider` turns a burst of calls into one reload of `["fleet"]`, `["robot-state"]`, `["sensor-kit"]` and the fleet rows marked standalone (the robot page's, which re-reads itself and which no fleet query fills), 250 ms after the last (F-11 amendment). The robot queries carry no site, so all of them are reloaded, and only those on screen refetch. Reloading every fleet row would read each card's robot twice, over the scale budget (Goal 7).
- **The 20 s re-read:** while screen 01 or screen 02 is visible, the console re-reads the fleet query every 20 s. This one read:
  - refreshes every robot's `onlineUntil`, which the 30 s lease renewal (no event) moves forward, so a quiet, healthy robot stays online;
  - picks up renames, newly registered robots and anything a lost event missed (events are best-effort, ADR-0011);
  - covers sites the page cannot watch: the socket allows 50 sites per session (F-09), so above 50 the page watches the first 50 by name and the re-read covers the rest, which the header says.
- **Offline:** each card applies the lease itself: a robot is shown online only while `connected` and `now < onlineUntil`, with `now` corrected by the offset between `serverTime` and the browser's clock. A stopped `robot-link` renews nothing, so every card turns Offline within 65 s.
- **A moved robot:** its row is keyed by robot ID, so the next `robot.state` (published on both sites, F-08 §5) or the next re-read brings its new site; no card breaks.
- **Live updates paused:** `LiveClient` reports its state through a new `onStatus("live" | "paused")` option; while paused, both pages say "Live updates paused", keep the lease timers running and keep the 20 s re-read.

### 5. The command bar

**Gates, in order** (one function, tested on its own):

| Gate | Source | Result when not met |
| --- | --- | --- |
| 1. The person holds `robots.command` at the robot's site | grants | no command bar (hidden, CLAUDE.md §6) |
| 2. The verb is offered by F-10 (`end mission`, `stop request`, `reset`) | constant | hidden |
| 3. The robot supports the verb | `supported_commands` | hidden; unknown (null) counts as supported, so a robot that has not reported is not stripped |
| 4. The robot allows the verb now | `allowed_commands`, online | disabled, with the reason from the table below |

Stop is the exception to gates 3 and 4: it is shown and enabled whenever gate 1 passes, even if the robot leaves it out of `Hello`; a refusal appears as its outcome.

**Disabled reasons** (written in the console, from fields already stored):

| Verb | Condition | Reason shown |
| --- | --- | --- |
| End mission, Reset | offline | "Robot offline" |
| End mission | no `run_id` | "No mission running" |
| Reset | no latched error | "No error to reset" |
| any | not in `allowed_commands`, none of the above | "Not allowed while <activity>" |

While a robot is offline, its stored `allowed_commands` is ignored: everything but Stop is disabled with "Robot offline".

**Reset** is a command-bar verb like End mission. While an error is latched, pressing it opens the confirmation in the error panel (§6); the reset is sent from there.

**Labels from effects:** End mission is labelled from its declared effect: `COMMAND_EFFECT_RETURNS_TO_MISSION_HOME` (which both the shim and `robot-sim` declare) → "Return to mission home"; any other effect (`COMMAND_EFFECT_UNSPECIFIED`, a value added after v1, or none reported) → "End mission". Stop's warning line under the mandatory hint comes from its effect: `COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR` → "Q-07 will hold an error until someone resets it."

**Revisions** (F-08 §7): none for `stop request`; the run ID for `end mission`; the latched `error_id` for `reset`.

**Lifetimes:** the console sends `ttlMs` 30,000 for Stop and 10,000 for End mission and Reset. The API is unchanged; F-08 allows up to 60,000.

**Outcomes: the server-state table** (the same for every viewer; from the latest command of the verb in the state read, updated on `robot.command.queued` and `robot.command.changed`):

| Command state | Robot | Shown |
| --- | --- | --- |
| queued | online | "Sent · waiting for Q-07" |
| queued | offline | "Waiting for Q-07 · expires <time>" |
| accepted | — | "Accepted by Q-07" |
| completed | — | End mission, Reset: "Done"; Stop: "Stopped · Q-07 holds an error until someone resets it" |
| rejected | — | "Q-07 refused: <reason>"; for a reset refused with revision mismatch: "A different error is now latched: <reason>" |
| expired | — | "Not confirmed: Q-07 did not receive the <verb>"; for Stop, with "Send a new stop" |

**Outcomes: the sending tab's banner** (results only the tab that sent the request has):

| Request result | Shown | Action |
| --- | --- | --- |
| 503 | "<Verb> not sent"; for Stop, with the mandatory hint | "Retry", with the same command ID |
| 429 | "Too many commands from this session. Wait a minute." | — |
| network error or timeout | "Not sure the request arrived" | "Retry", with the same command ID: a repeat answers 200 with the stored command |

- **Retry and new:** "Retry" always repeats the same command ID; "Send a new stop" always creates a new one. They are different buttons with different words.
- **Command ID:** shown with a copy button under each outcome, for triage against the logs and the audit trail.

**The reconnect prompt** is one function, shown on screen 02 and as the card's alert line, true when all hold:
- the latest stop request is `expired`;
- the robot is online, `connectedAt` is later than that stop's `expiresAt`, and its first status since reconnecting has arrived (`state_changed_at` later than `connectedAt`);
- the activity is not error, idle, charging, maintenance or paused;
- no newer stop request exists.

A robot that reconnects holding a stop-request error has already applied the stop: its acknowledgement was lost, although the server recorded the command as expired. No prompt is shown.

**StopButton:** press-and-hold for 600 ms, with a visible fill; Enter or Space held for 600 ms from the keyboard; the mandatory hint always under it (rule 3); placed apart from the other commands at the end of the bar.

### 6. The reset confirmation

- **Where:** in the error panel of screen 02, opened by the command bar's Reset while an error is latched.
- **Bound to one error:** the checkbox state is keyed by the robot and its current `error_id`. It is cleared when the `error_id` changes, when the robot goes offline, and when it reconnects (`connectedAt` changes). The panel's Reset button is disabled with "Confirm the area is safe first" until the box is ticked.
- **What is sent:** a reset with `revision` = the `error_id` on screen and `reset.areaConfirmedSafe = true`; `api` fills the confirming person and time (F-08).
- **Shown before reset:**
  - the error reason as the primary label, and its time (`errorSince`);
  - the robot's message as secondary text, marked "reported by the robot";
  - when the reason is a stop request, who stopped it and when, from the latest stop request's `issuedBy` and `issuedAt`.
- **Audit:** when `api` queues a reset, it reads presence in the same transaction and copies the `error_reason` and `error_since` of the `error_id` named in the revision into the audit details (two new optional details). The client sends nothing extra; the audit record holds what was latched, not what a browser says it showed.

### 7. Screen 01

- **Header:** "Fleet", "N robots · <sites> · live", and the site selector ("All sites · N" or one site). "Live map" and "New mission" are hidden until F-14 and F-18 add their pages (F-02's rule: no link to a page that does not exist).
- **KPI tiles:**
  - "Robots working": working (inspecting, guiding, navigating) out of all, with "N charging · N offline";
  - "Open alarms", "Missions today", "POIs inspected today": empty states until F-22, F-18 and F-20.
- **Tabs:** All, Needs attention (Goal 1), Inspection (role inspection), Meet & Greet (role guide), each with its count; a grid or list toggle, the list being the DataTable twin of the grid (CLAUDE.md §20.6).
- **Cards (RobotCard):**
  - the status (`StatusChip`, which already renders Offline with its relative time); name, model and role;
  - the task line: "<mission name> · waypoint 4 of 9" when running, "Ready · no mission" when idle, the maintenance reason, or "never connected";
  - a progress bar when running;
  - telemetry: battery (Telemetry), signal (when the robot reports it), "Updated N s ago";
  - at most one alert line: the latched error's reason, or the stop prompt (§5);
  - the whole card links to screen 02.
- **Order:** as Goal 1.
- **Side panels:** "Open alarms" and "Upcoming missions" show empty states until F-22 and F-18.

### 8. Screen 02

- **Route:** `/fleet/$robotId`. The page reads the robot's fleet row (`GET /v1/fleet?robotId=`), which gives its site, then the state read.
- **Header:** name and status; model and role; telemetry (battery, signal, "Updated N s ago"); the command bar (§5) with StopButton at the end.
- **Tabs:** Overview only. Missions, Captures, Alarms and Settings are hidden until their items add them.
- **Overview:**
  - "Current mission": the run's mission name, "manual run" or "dispatched", waypoint progress with its bar; or "No mission running";
  - the error panel with the reset confirmation (§6), when an error is latched;
  - the map panel: an empty state until F-14;
  - "Points of interest", the capture card, "POIs waiting for analysis" and "Sensor platform": empty states until F-15, F-12/F-20 and F-11.

### 9. Empty states and their owners

| Panel or action | Screen | Owner | Empty state |
| --- | --- | --- | --- |
| Open alarms tile and panel | 01 | F-22 | "No alarm data yet. Alarms appear once inspections are analysed." |
| Missions today, Upcoming missions | 01 | F-18 | "No missions yet. Scheduled and dispatched missions appear here." |
| POIs inspected today | 01 | F-20 | "No inspections yet." |
| Live map, New mission actions | 01 | F-14, F-18 | hidden |
| Map panel | 02 | F-14 | "The live map arrives with the site's map." |
| Points of interest | 02 | F-15 | "No points of interest yet." |
| Latest capture, POIs waiting for analysis | 02 | F-12, F-20 | "No captures yet." |
| Sensor platform | 02 | F-11 | "No sensors registered for this robot yet." |
| Missions, Captures, Alarms, Settings tabs | 02 | F-18, F-12, F-22, later | hidden |
| Route progress (POI 11 of 18) | 01, 02 | F-18 | waypoint progress only |

Each owner's backlog entry gains the line "replaces F-10's empty state for <panel>", in the same commit as this design.

### 10. Design-system components

**New** in `packages/design-system`, under F-01's contribution contract (tokens only, reserved colours only through `tones.ts`, a guideline file each, contrast pairs registered, stories in both themes with axe):
- **RobotCard:** as §7; the robot model's image in the media area, by model code, with a neutral silhouette for a model with none (build phase 6; Unitree's permission, input 11, still open); Offline in greyscale; selected with an accent ring.
- **KpiTile:** label, a `data-xl` value with its unit, one delta line; an empty variant.
- **Telemetry:** battery (pill and per cent, coloured by the CLAUDE.md §20.6 thresholds), signal (four bars), and an "unknown" form for each.
- **StopButton:** as §5, using `tones.ts`'s existing danger treatment.
- **ProgressBar:** the run's progress, with its text.

**Reused:** `StatusChip`, `EmptyState`, `CopyButton`, `Checkbox`, `ConfirmDialog`, `Tabs`, `DataTable`, `Notice`.

Stories cover all nine statuses in both themes from synthetic seed data under `fixtures/synthetic/`.

### 11. The dev fleet

- **Registering:** `pnpm dev:fleet -- --tenant <name or id> [--scene <file> | --robots <n> [--site <name>] [--prefix <p>]]` runs a tools-profile container, `dev-fleet`, built from `services/api`'s `link-test` stage, with the dev robot CA's intermediate mounted read-only. The default scene is `dev-fleet.json`; `--robots` registers that many idle robots instead (the end-to-end tests use it). It:
  - finds the tenant in `app.tenants` by name or ID through the `humanagi_platform` login (tenant aliases live only in Keycloak), and stops with a clear message if there is none;
  - creates a site "Dev fleet" (timezone UTC) if missing;
  - registers the scene's robots there with synthetic names, on the seeded robot models, the way F-07's enrollment does: the tenant's first tenant admin is `created_by` and `issued_by`, one enrollment token per robot is written as used, and the audit rows `robots.robot.registered` and `robots.certificate.issued` are written with actor system;
  - issues each robot's certificate with `issueRobotCertificate` and stores it as current;
  - writes `robots/<robotId>/{cert,key}.pem`, `root.pem` and a manifest (`robots.json`: name, robot ID, site ID) to `deploy/compose/certs/dev-fleet-out/`, owned by the host user;
  - publishes `robot.certificate.changed`.

  Running it again reuses the robots and their certificates. It is never part of an install: tools profile only, dev robot CA only.
- **Running:** the command then starts `robot-sim`'s CLI on the host in a new `--fleet` mode, which reads the manifest and the certificates, and never issues certificates of its own. It connects to `localhost:${ROBOT_LINK_PORT}` (read from `deploy/compose/.env`).
- **The scene** (`packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json`, with the synthetic header; in its own folder, so the conformance runners never read it as a scenario) lists each robot with a fixed starting state: activity, battery and charging, link type and signal, maintenance reason, a latched error, and for running robots a mission to run. `SimRobot` gains the setters this needs.
- **Status coverage:**

| Status | How the scene shows it |
| --- | --- |
| Idle | a robot with no run |
| Charging | activity charging, charging on |
| Inspecting | an inspection robot running a mission |
| Guiding | a guide robot running a mission (a guided run) |
| Navigating | a robot between waypoints with no inspection |
| Paused | a robot whose run is paused after its first waypoint (`pauseRun()`) |
| Error | a robot that latches `position_lost` |
| Offline | a robot registered but never started |
| Maintenance | a robot in maintenance with a reason |

- **Guided runs:** `robot-sim`'s navigation runs a guide robot's mission in `GUIDING`, so Guiding shows waypoint progress like Inspecting.
- **Runs keep going:** a scene robot that runs a mission starts it again when it ends, so the running statuses last for a review.

### 12. The shim's stop reason

The shim decides the reason once, when it assigns a new `error_id` to an `EMERGENCY_STOP` latch: `ERROR_REASON_STOP_REQUEST` if it handed the agent a stop request within the 30 s before the latch (by its monotonic clock), otherwise `ERROR_REASON_OTHER` with the agent's message. The reason is stored next to the `error_id` in the shim's stored meta (`error_reason`). After a gap (start-up or an agent reconnect) the shim assigns a new `error_id` even for the same latch; when the robot was latched in `EMERGENCY_STOP` before the gap and still is, the stored reason is carried to the new `error_id` and not decided again. So the reason never changes for one latch, across restarts and reconnects. This is an F-41 code change, recorded in the F-41 design with a dated note.

### 13. Tests

- **robot-link (unit):** presence v2 mapping; clamping and the null mapping (an out-of-range snapshot is still written); list comparison by value (the same snapshot twice writes once); Hello's verbs in the first write; a lease renewal leaves `state_changed_at` alone; the error fields clear together.
- **api (unit and database):**
  - the fleet read: grants for all sites, for some sites, and none; `siteId` and `robotId`; the bound and `truncated`; retired robots excluded; robots never connected included; no position; another tenant's robots never returned;
  - the state read's new fields and `latestCommands`;
  - the reset's audit details copied from presence;
  - `API_LIVE_CHANNELS` excludes `hf_live_pose`;
  - presence v2 in the catalog and cross-tenant tests, and `supported_commands` written to the real database;
  - the OpenAPI diff is additive.
- **console (component):** the gates; the disabled reasons; both outcome tables; the prompt; the reset confirmation's life; the lease timer; the query keys and the per-robot debounce; the coalesced reload; the 20 s re-read; screen 01's counts, tabs, order and empty states; screen 02's states and empty states.
- **design-system:** stories with axe in both themes for the five components and all nine statuses.
- **shim:** the stop reason with and without a recent stop hand-off, still a stop request more than 30 s after the latch, and kept across a restart.
- **The shim against the real `robot-link`, on the host:** the existing host-side test, extended: the container fixture also writes an operator session and the robot's site, and the host test sends end mission (refused with no run), stop (accepted, then completed with the error latched and the reason "stop request") and reset naming that error (completed) through Nginx; the supported verbs in presence are the shim's four.
- **robot-sim:** the setters, guided runs, the `--fleet` mode, and a scene test that sees every status.
- **End to end** (Playwright on the real stack, a `fleet` project in the existing `console-stack` job):
  - Goal 2's status latency;
  - Goal 3's Offline timing (a dropped link, a stopped `robot-link`) and a healthy robot that stays online for 120 s;
  - Goals 5 and 6: stop, end mission and reset on a `robot-sim` robot, including offline, expired, the reconnect prompt and a second session;
  - Goal 7's request budget with 50 robots.

## Alternatives Considered

"Rejected by author" records the author's decision in the brainstorm (`concepts_brief.md`) or in the review (see "Review decisions"); each entry states its trade-off.

### A demo-data layer only the console sees

*   **Pros:** every panel of screens 01 and 02 looks complete now.
*   **Cons:** invented alarms, captures, POIs and maps shown as if real, which the fixture policy forbids (CLAUDE.md §5.2); a second data model that diverges from the real APIs.
*   **Reason for Rejection:** Rejected by author: the console shows only real data or a labelled empty state; the later items would replace a demo layer anyway.

### Building the data items before F-10

*   **Pros:** F-10 would ship with every panel filled.
*   **Cons:** F-11, F-12, F-13, F-15, F-20 and F-22 need inputs that are still missing (5, 6, 8 and 9); operators would wait months for a fleet screen.
*   **Reason for Rejection:** Rejected by author: each later item fills its panel when its turn comes.

### Thin temporary back ends inside F-10

*   **Pros:** panels show data from real endpoints.
*   **Cons:** the later items would redo the work; maps, POIs and thresholds would have to be invented, which is physical data the fixture policy forbids.
*   **Reason for Rejection:** Rejected by author: the work would be thrown away, and it needs invented physical data.

### Robots moving on a map in F-10

*   **Pros:** the dashboard's map panel would be alive.
*   **Cons:** there is no real map (input 5), and the live map with its subscriptions is F-14's.
*   **Reason for Rejection:** Rejected by author for F-10; F-14 brings it.

### Position shown as data before the map

*   **Pros:** an operator could see where a robot is in map coordinates.
*   **Cons:** coordinates without a map mean little to an operator; positions would have to reach consoles, which F-10 stops.
*   **Reason for Rejection:** Rejected by author: no position until the live map.

### Per-page position subscriptions in F-10

*   **Pros:** F-08 deferred them here; consoles would receive positions only on pages that ask.
*   **Cons:** no F-10 page shows a position, so the subscription would have no user until F-14.
*   **Reason for Rejection:** Rejected by author: F-10 stops positions reaching consoles; F-14 builds the subscription with the map.

### Offering Pause, Resume and Skip POI now

*   **Pros:** `robot-sim` robots support them, and F-08 built them.
*   **Cons:** the shim does not support them, so field robots would never show them; they belong with mission dispatch.
*   **Reason for Rejection:** Rejected by author: F-10 offers End mission, Stop and Reset; F-18 adds the rest.

### One site at a time on screen 01

*   **Pros:** reuses the per-site reads; no new tenant-level read.
*   **Cons:** an operator responsible for several sites would switch sites to find the robot that needs them, which is the screen's single job.
*   **Reason for Rejection:** Rejected by author: all sites, filtered to the person's `fleet.view` sites.

### "Running" only, with the progress bar left to F-18

*   **Pros:** no presence writes for progress.
*   **Cons:** the progress bars stay empty until F-18, although robots already report waypoint progress.
*   **Reason for Rejection:** Rejected by author: live waypoint progress now.

### A progress rate limit

*   **Mechanism:** a progress-only change written at most once per robot every 5 s, with a timer that flushes the held value.
*   **Pros:** caps progress writes if a robot reported waypoints very fast.
*   **Cons:** state and a timer in `robot-link`, for a limit that seldom applies: waypoints are seconds apart, and other changes are already written unlimited.
*   **Reason for Rejection:** Rejected by author in the review: Goal 7's scenario measures the write rate; a limit can be added if it shows a problem.

### A dev fleet of shim robots, or a mix of shim and `robot-sim` robots

*   **Pros:** the dev fleet would show a shim robot's real limits on screen.
*   **Cons:** shim robots show only 5 of the 9 statuses; each needs its own Python shim and fake navigation process, which would need a long-running mode.
*   **Reason for Rejection:** Rejected by author: the dev fleet is `robot-sim` only, and the shim is covered by a test against the real `robot-link`.

### A scripted dev fleet with a control channel

*   **Mechanism:** a scene loop (repeated runs, pauses, offline periods) and commands typed on the CLI's standard input to change robots while they run.
*   **Pros:** a developer could move a robot between statuses without restarting the fleet.
*   **Cons:** a loop runner, a scene schema and a command grammar whose only user is the manual review; the tests drive robots in-process, and Storybook covers the status review.
*   **Reason for Rejection:** Rejected by author in the review for F-10: fixed starting states are enough for the screen review; the scripted fleet becomes a later backlog item.

### Guiding shown as a static status

*   **Mechanism:** a guide robot shows Guiding without a run.
*   **Pros:** no change to `robot-sim`'s navigation.
*   **Cons:** Guiding would never show waypoint progress, so the guide robot's card could not be reviewed as it will look.
*   **Reason for Rejection:** Rejected by author in the review: a real guided run in `robot-sim`.

### More friction on Reset, or Reset only for some roles

*   **Pros:** press-and-hold or typing the robot's name makes a careless reset harder; limiting it to site managers adds a second person.
*   **Cons:** a robot stopped by an operator would wait for someone else; binding the confirmation to the error prevents an old confirmation from clearing a new error (Goal 6).
*   **Reason for Rejection:** Rejected by author: a checkbox plus Reset, the reason shown, every operator.

### Reset only in the error panel

*   **Mechanism:** Reset appears only while an error is latched, in the error panel.
*   **Pros:** no disabled Reset on a healthy robot.
*   **Cons:** the command bar would change shape with the robot's state, and an operator would look for Reset in two places.
*   **Reason for Rejection:** Rejected by author in the review: Reset is a command-bar verb, disabled with "No error to reset".

### Stop disabled while the robot is offline

*   **Pros:** an operator could not believe a queued stop had reached the robot.
*   **Cons:** a robot briefly out of coverage could not be stopped the moment it returns.
*   **Reason for Rejection:** Rejected by author: Stop is always enabled and shows the real outcome.

### Stop with 10 s and a countdown, or the full 60 s

*   **Pros:** with 10 s a stop cannot land more than 10 s after it was sent; 60 s covers longer outages.
*   **Cons:** 10 s loses the stop for most short outages; 60 s lets a stop land a minute after the situation changed.
*   **Reason for Rejection:** Rejected by author: 30 s for Stop; 10 s for Reset, so an old confirmation cannot land late.

### A fixed "End mission" label, or the screen's "Return to dock"

*   **Pros:** one label for every robot; the reference screen unchanged.
*   **Cons:** "Return to dock" claims something no v1 robot promises; a fixed label hides what this robot will do (CLAUDE.md §20.1).
*   **Reason for Rejection:** Rejected by author: the label comes from the robot's declared effect.

### A new v1 reason for the agent's emergency stop, or no change

*   **Pros:** a protocol reason would let every robot report it; no change costs nothing.
*   **Cons:** a protocol change for one robot family; no change keeps claiming "stop request" for emergency stops the platform did not send.
*   **Reason for Rejection:** Rejected by author: a shim-only fix with no protocol change.

### A shorter lease for faster Offline

*   **Mechanism:** a 30 s lease renewed every 15 s.
*   **Pros:** Offline after a stopped `robot-link` within about 35 s.
*   **Cons:** renewals rise from about 7 to 13 single-row writes a second at 200 robots, a small cost; the console's 20 s re-read would have to drop below 15 s.
*   **Reason for Rejection:** Rejected by author: 65 s after `robot-link` stops meets Goal 3.

### Event-only refresh

*   **Mechanism:** the console refreshes only on live events.
*   **Pros:** no periodic reads.
*   **Cons:** the 30 s lease renewal publishes no event, so a quiet, healthy robot turns Offline on screen; renames and lost events go unnoticed.
*   **Reason for Rejection:** Rejected by author in the review: the 20 s fleet re-read.

### A per-site liveness event, or renewals that publish

*   **Mechanism:** `robot-link` publishes one IDs-only event per site every 30 s, or each lease renewal publishes `robot.state`.
*   **Pros:** no periodic reads.
*   **Cons:** a new event type (or about 7 events a second at 200 robots, each reaching every console), and no recovery from a lost event.
*   **Reason for Rejection:** Rejected by author in the review: the 20 s fleet re-read covers liveness, renames and lost events in one mechanism.

### A coalesced fleet refetch on every change

*   **Mechanism:** any `robot.state` event marks the fleet stale; the whole fleet is re-read at most once a second.
*   **Pros:** one code path for every change.
*   **Cons:** one read a second per console while anything moves, each returning every robot.
*   **Reason for Rejection:** Rejected by author: single-robot reads on events, plus the 20 s re-read.

### State events that carry the changed fields

*   **Mechanism:** `robot.state` carries the changed presence fields, as `robot.pose` carries its pose.
*   **Pros:** no reads for changes.
*   **Cons:** a second exception to ADR-0011's IDs-only rule; the 1 KiB limit; the robot's message must still be read separately; a lost event leaves a card stale.
*   **Reason for Rejection:** Rejected by author: single-robot reads.

### A fleet-scoped live subscription

*   **Mechanism:** one subscription covering all the person's `fleet.view` sites, in F-09's protocol.
*   **Pros:** no 50-site limit; one `subscribed` per page.
*   **Cons:** a protocol change in F-09's hub, with a server-side site set per socket and a re-resolve on every grant change.
*   **Reason for Rejection:** Rejected by author in the review: the coalesced reload and the 20 s re-read give the same result without a protocol change.

### Batched single-robot reads

*   **Mechanism:** the robot IDs that come due in a 250 ms window are fetched in one read.
*   **Pros:** a reconnect storm costs a few reads instead of one per robot.
*   **Cons:** a batcher that maps partial failures back to each robot, for a burst F-08's sizing keeps under 200 small reads.
*   **Reason for Rejection:** not needed at F-08's sizing; can be added behind the same query keys.

### A link-service heartbeat

*   **Mechanism:** `robot-link` renews one heartbeat row every 5 s; the reads return `linkAliveUntil`.
*   **Pros:** Offline after a stopped `robot-link` within about 15 s.
*   **Cons:** a second liveness source that can disagree with presence, for example during ADR-0045's partial outage.
*   **Reason for Rejection:** Rejected by author: 65 s meets Goal 3.

### A resync from `robot-link` after its start-up reset

*   **Mechanism:** `robot-link` publishes `robot.state` for every robot it marks disconnected at start-up.
*   **Pros:** consoles learn of the reset at once.
*   **Cons:** it covers only a restart, not a `robot-link` that stays down.
*   **Reason for Rejection:** Rejected by author: the console applies each robot's lease itself, which covers both cases within 65 s.

--------------------------------------------------------------------------------

## Non-Functional Requirements

- **Security and privacy.**
  - The fleet read is filtered to the person's `fleet.view` sites inside the tenant transaction (rule 8).
  - Commands keep F-08's `robots.command` check at the robot's site.
  - The reset's audit details come from presence, not from the client.
  - Robot-written text is length-capped, shown as plain text, never logged in full (rule 15, CLAUDE.md §5.3) and never put in events.
  - The dev fleet runs only in the tools profile, with the dev robot CA.
- **Performance.**
  - **Fleet read:** one query per tenant joining robots, presence and the latest stop per robot (served by a new index on commands by robot, verb and time), bounded at 1,000 robots.
  - **The 20 s re-read:** at most 200 rows per console every 20 s at F-08's sizing.
  - **Single-robot reads:** debounced at 250 ms per robot.
  - **Consoles no longer receive positions,** which removes about one message per robot per second per console at the default rate.
- **Rollout and rollback.**
  - The migration adds nullable columns and an index, forward-only, with no back-fill.
  - **Deploy order:** migrate, then `robot-link` (its restart makes every robot reconnect and fill the columns), then `api` and the console.
  - **Rollback:** roll back `api` and the console freely; an older `robot-link` would leave the v2 columns frozen with old values, so `robot-link` is never rolled back alone: its rollback also nulls the v2 columns. The OpenAPI changes are additive.

## Risks & Mitigations

| Risk | Effect | Mitigation | Status |
| --- | --- | --- | --- |
| A tenant with more than 50 sites | The Fleet page cannot watch every site live | The first 50 are watched; the 20 s re-read covers the rest; the header says so | Accepted |
| A tenant with more than 1,000 robots | The fleet read is truncated | `truncated: true`, stated on the page; paging is left to a later item | Accepted |
| The browser's clock is wrong | The lease timer shows Offline early or late | `serverTime` in every read; the console uses the offset | Mitigated |
| Many robots reconnect at once | A burst of single-robot reads | Debounced per robot; at most one read per robot | Accepted |
| An operator trusts a queued stop | A robot out of coverage is believed stopped | The outcome says "Waiting for Q-07 · expires <time>", then "Not confirmed", then the reconnect prompt | Mitigated |
| Stop shares the 30-a-minute command limit | A Stop after many other commands gets 429 | The banner says "Too many commands from this session", with the mandatory hint | Accepted |
| An old confirmation clears a new error | A reset after the situation changed | The box is bound to the `error_id`, cleared on change, offline or reconnect; the reset names that `error_id` | Mitigated |
| The agent enters `EMERGENCY_STOP` by itself | The console names the wrong cause | The shim says "stop request" only after it sent one, decided once per error | Mitigated |
| The dev-fleet container holds the dev robot CA's intermediate | It can issue robot certificates for the dev CA | Tools profile only; dev robot CA only; never in an install | Accepted |
| Empty panels for months | Screens 01 and 02 look unfinished | Empty states written for operators; each owner's backlog line replaces them | Accepted |
| Robot product images are Unitree's copyright | Shipping them without permission | Images by model code since build phase 6, with their sources in `packages/design-system/src/assets/robots/README.md`; replaced by Unitree's media-kit files, or confirmed, before a customer ships (input 11) | Open |

## Detailed Implementation Plan

Targets are grouped by build phase, and each phase ends with its gate. A phase is committed after the author's go-ahead, with CI green. Every phase's commit also:
- updates F-10's status in `docs/backlog.md` and `docs/designs/README.md`;
- adds that phase's build notes to this design.

Each target names its files, marked (Create) or (Modify), and the changes. Paths are from the repository root; a bare file name is in the folder of the path before it.

### Build phase 1: records and the data path

#### 1. `docs/backlog.md` (Modify)

*   **Proposed Changes:**
    - F-10:
      - the stub line names End mission, Stop and Reset;
      - "Implements" marks UC-02 and UC-04 as partial and adds D-38;
      - adds a line for the NFR-02 measure;
      - adds a line: `api` does not listen for `robot.pose` until F-14.
    - Acceptance lines "replaces F-10's empty state for <panel>" in F-11, F-12, F-14, F-15, F-18, F-20 and F-22, as the table in Technical Plan §9.
    - F-14: "subscribes to positions per page; restores `api`'s position channel".
    - F-18: "adds Dispatch, Pause, Resume and Skip POI to the offered verbs; route progress (POI n of m)".
    - A new item after F-10: "Scripted dev fleet: scene loops and a control channel" (Lite).

#### 2. `docs/designs/F-08-robot-link.md`, `docs/designs/F-09-live-events.md`, `docs/designs/F-41-robot-shim.md`, `docs/designs/F-01-design-system.md`, `docs/adr/0011-live-events-listen-notify.md` (Modify)

*   **Proposed Changes:** a dated "Amended by F-10" note in each:
    - F-08: presence v2 (F-08 §4 and §8); the risk row "Pose fan-out to every console on a site" is closed: `api` no longer listens for positions; a runbook line for rolling back `robot-link`: run `UPDATE app.robot_presence SET supported_commands = NULL, allowed_commands = NULL, error_reason = NULL, error_message = NULL, error_reset_required = NULL, maintenance_reason = NULL, charging = NULL, mission_name = NULL, progress_reached = NULL, progress_total = NULL` as the schema owner, so no frozen value is shown;
    - F-09: `api` does not listen on `hf_live_pose` until F-14; the registry callback receives the whole event; `LiveClient` reports its status;
    - F-41: the shim decides an `EMERGENCY_STOP` latch's reason once, from a stop hand-off within the previous 30 s (Technical Plan §12);
    - F-01: StopButton is built by F-10, not F-18;
    - ADR-0011: `api` does not listen on `hf_live_pose` until F-14 restores it with per-page subscriptions.

#### 3. `CLAUDE.md`, `docs/architecture/architecture-design.md` (Modify)

*   **Proposed Changes:** the RobotPresence row of the data model gains "supported and allowed commands, error reason and message, maintenance reason, charging, mission name and progress", in the same commit, so that `pnpm check:docs` passes.

#### 4. `db/migrations/20261221100000_robot_presence_v2.sql` (Create)

*   **Proposed Changes:** following the migration template (`SET LOCAL ROLE humanagi_owner`, an empty `migrate:down`):
    - the nullable columns of Technical Plan §2 on `app.robot_presence`, with these CHECKs:
      - `supported_commands`: `jsonb_typeof(supported_commands) = 'array' AND jsonb_array_length(supported_commands) <= 32`;
      - `allowed_commands IS NULL OR (cardinality(allowed_commands) <= 7 AND array_to_string(allowed_commands, ',') ~ '^([a-z_]{1,32}(,[a-z_]{1,32})*)?$')`;
      - `error_reason IS NULL OR error_reason ~ '^[a-z_]{1,32}$'`;
      - `error_message`, `maintenance_reason`, `mission_name`: `octet_length` at most 512, 256 and 128;
      - progress: `progress_total >= 0 AND progress_reached BETWEEN 0 AND progress_total`;
    - the index `commands_robot_verb` on `app.commands (tenant_id, robot_id, verb, created_at DESC)`, for the latest command per verb.

    No grant changes: F-08's grants cover the table.

#### 5. `packages/db/src/robot-link.ts`, `packages/db/src/robot-link.test.ts` (Modify)

*   **Proposed Changes:** `PresenceChange` and its column map gain the new fields; `supported_commands` is passed as `JSON.stringify(...)` with a `::jsonb` cast; a test that the new columns are written by name.

#### 6. `services/robot-link/src/presence.ts`, `presence.test.ts`, `connection.ts`, `connection.test.ts`, `server.test.ts` (Modify)

*   **Proposed Changes:**
    - `snapshotFields` maps the new fields: sorted lists, lower-case v1 enum names, unknown values as null, progress clamped, robot-written text cut to its byte limit on a UTF-8 character boundary;
    - the comparison of two snapshots compares lists by value;
    - `state_changed_at` is set on snapshot-driven writes;
    - the connection keeps `Hello`'s supported verbs with effects; `PresenceSink.connected(c, supported)` gains the list, and the first write includes it;
    - tests:
      - the same snapshot twice writes once;
      - an out-of-range snapshot is still written, clamped;
      - Hello's verbs in the first write;
      - the byte limits;
      - a lease renewal leaves `state_changed_at` alone;
      - the error fields clear together;
    - `server.test.ts`'s `RecordingPresence` follows the new signature.

#### 7. `services/api/src/routes/fleet.ts` (Create), `services/api/src/routes/fleet.test.ts` (Create), `services/api/src/robots/store.ts`, `services/api/src/routes/robot-schemas.ts`, `services/api/src/routes/robots.ts`, `services/api/src/routes/commands.ts`, `services/api/src/routes/commands.test.ts`, `services/api/src/server.ts`, `services/api/openapi/v1.json`, `packages/db/src/audit/actions.ts`, `packages/db/src/audit/entry.test.ts` (Modify)

*   **Proposed Changes:**
    - `GET /v1/fleet` (Technical Plan §3.1):
      - declared `{ authority: "tenant" }` with no capability, and `audit: "none"`;
      - the site set from `capabilitiesOf(grants)`;
      - `siteId` and `robotId`;
      - the 1,000 bound;
      - its schema `FleetSchema`, and `fleetOf` in `store.ts` (robots joined with presence and the latest stop per robot; the issuer's name through `LEFT JOIN app.tenant_people() p ON p.out_person_id = c.issued_by`, reading `out_name`, nullable);
    - the state read gains the fields of §3.2;
    - `latestCommands` entries are `CommandSchema` plus `issuedBy`: `toCommand(row)` with `issuedBy` added, reusing `commands.ts`'s `CommandRow`, `COLUMNS` and `toCommand`, moved to `robots/store.ts` and exported;
    - `commands.ts`: when a reset is queued, it reads presence and copies `error_reason` and `error_since` for the named `error_id` into the audit details; `actions.ts` gains the two optional details (`error_reason`: a lower-case v1 name; `error_since`: a timestamp), tested in `entry.test.ts`;
    - the route is registered in `server.ts`; the OpenAPI document is regenerated with `pnpm --filter @humanagi/api openapi:update`;
    - unit tests with the fake database.

#### 8. `services/api/src/live/channels.ts`, `services/api/src/live/channels.test.ts` (Create), `services/api/src/index.ts` (Modify)

*   **Proposed Changes:** `channels.ts` exports `API_LIVE_CHANNELS = Object.values(LIVE_CHANNELS).filter((c) => c !== LIVE_CHANNELS.pose)`; `index.ts` builds `api`'s `PgLiveBus` with it; `channels.test.ts` asserts that it excludes `LIVE_CHANNELS.pose` and keeps every other channel.

#### 9. `services/api/test/db/fleet.int.test.ts` (Create), `services/api/test/db/catalog.int.test.ts`, `services/api/test/db/cross-tenant.int.test.ts`, `services/api/test/db/robot-link-db.int.test.ts`, `services/api/test/db/commands.int.test.ts`, `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/auth/sessions.int.test.ts`, `services/api/test/robots/robots.int.test.ts` (Modify)

*   **Proposed Changes:**
    - `fleet.int.test.ts`: the fleet read against PostgreSQL:
      - an all-sites grant, a site grant, and a person with none;
      - `siteId` and `robotId`;
      - the bound and `truncated`;
      - retired robots excluded; robots never connected included;
      - no position;
      - another tenant's robots never returned;
      - a stop sent by a former member reads with `issuedBy` null;
    - `catalog` and `cross-tenant`: the presence v2 columns;
    - `robot-link-db`: `supported_commands` written through `robot-link`'s real database login; `allowed_commands` written empty and with four verbs;
    - `commands`: the reset's audit details from presence;
    - `tenants.ts`: presence rows with v2 values;
    - the permission matrix gains `GET /v1/fleet`: every tenant role gets 200, a platform session 403, a signed-out request 401;
    - `robots.int.test.ts`: the state read's new fields.

**Gate for build phase 1:** `pnpm lint`, `pnpm typecheck`, `pnpm test`; `pnpm test:db`; `pnpm test:link` (F-08's link tests unchanged); the OpenAPI diff is additive; `pnpm check:docs`.

### Build phase 2: the dev fleet and the shim

#### 10. `packages/robot-sim/src/robot.ts`, `packages/robot-sim/src/nav.ts`, `packages/robot-sim/src/robot.test.ts`, `packages/robot-sim/src/nav.test.ts` (Modify)

*   **Proposed Changes:**
    - `SimRobot` gains setters, whose values live in its own fields and replace today's fixed snapshot values (battery 80, Wi-Fi 80, "Scheduled maintenance", "Latched error"):
      - `setBattery(percent, charging?)`;
      - `setLink(type, signal)`;
      - `setMaintenance(reason | null)`: sets activity MAINTENANCE with the reason; `null` restores the previous activity;
      - `latchError(reason, message)`: a new `error_id` from `randomUUID()`, activity ERROR;
      - `clearError()`;
      - `setActivity(activity)`: changes only the reported activity, for statuses without a run (idle, charging, navigating);
      - `pauseRun()`: activity PAUSED, with `resumeTo` set and the run kept.
    - A `role` option (`inspection` or `guide`), kept in `NavState.role`. In `nav.ts`:
      - `startRun` begins a guide robot's run in `GUIDING`;
      - `stepRun` in `GUIDING` moves to the next waypoint and stays in `GUIDING`, with no capture event;
      - `isRunning` includes `GUIDING`, and `allowedVerbs` treats it as a running activity;
      - PAUSED resumes to `resumeTo`.
    - `nav.test.ts`: the row for GUIDING changes to the running verbs.
    - Tests for each setter's effect on the next snapshot, for `pauseRun()`, and for a guided run.

#### 11. `packages/robot-sim/src/fleet.ts` (Create), `packages/robot-sim/src/fleet.test.ts` (Create), `packages/robot-sim/src/cli.ts`, `packages/robot-sim/src/cli.test.ts` (Modify), `packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json` (Create)

*   **Proposed Changes:**
    - `fleet.ts`: reads the scene, then applies each robot's starting state; running robots start their mission (`startManualRun`), with a waypoint time of 8 s, and start it again when it ends; the paused robot is paused after its first waypoint;
    - `cli.ts`: a `--fleet <scene>` mode with `--target` and `--certs`, which reads `robots.json` and the certificates (`robotsFromCerts`) and never calls `robotsIssued` or `issueRobotFiles`;
    - `dev-fleet.json`: 12 robots with synthetic names, covering the nine statuses (Technical Plan §11), on the seeded models, with the synthetic header; one robot is marked `start: false` (Offline);
    - tests:
      - `cli.test.ts`: the `--fleet` mode loads only the files;
      - `fleet.test.ts`: issues the scene's 12 certificates with `issueRobotFiles` into a temporary folder; a scene run against `TestLinkServer` sees every activity, and the never-started robot never connects.

#### 12. `services/api/scripts/dev-fleet.ts` (Create), `services/api/tsconfig.json`, `services/api/test/db/fixtures/synthetic/tenants.ts`, `deploy/compose/docker-compose.yml`, `deploy/compose/scripts/dev-certs.sh` (Modify), `deploy/compose/scripts/dev-fleet.sh` (Create), root `package.json` (Modify)

*   **Proposed Changes:**
    - `dev-fleet.ts` (Technical Plan §11): the options `--tenant <name or id>`, `--scene <file>`, `--robots <n>`, `--site <name>` and `--prefix <p>`; built on the link-test helpers (`issueFor` and the certificate storing of `seedRobotWithCertificate`, which gains `role` and `modelCode` parameters), but audited: the tenant's first tenant admin as `created_by` and `issued_by`, a used enrollment token per robot, and the audit rows `robots.robot.registered` and `robots.certificate.issued` with actor system;
    - `services/api/test/db/fixtures/synthetic/tenants.ts` (Modify): `seedRobotWithCertificate` gains `role` and `modelCode`;
    - `tsconfig.json`: `include` gains `scripts`, so lint and typecheck cover it;
    - Compose: a `dev-fleet` service (profile `tools`) built from the `link-test` stage, with a `command:` that runs `dev-fleet.ts`; the environment `DB_HOST`, `DB_PORT`, `DB_NAME`, `CA_FILE`, `PLATFORM_DB_PASSWORD`, `API_DB_PASSWORD`, `ROBOT_CA_DIR` and `LINK_OUT_OWNER`, as `robot-link-test` has them; volumes: its TLS client folder `certs/dev-fleet/`, the dev robot CA folder (read-only) and `certs/dev-fleet-out` as `/out`; `networks: [internal]`;
    - `dev-certs.sh`: issues the `dev-fleet` client folder;
    - `dev-fleet.sh`: reads `ROBOT_LINK_PORT` from `deploy/compose/.env`, runs the container, then `robot-sim`'s CLI on the host with `--fleet` and `certs/dev-fleet-out`;
    - root `package.json`: `dev:fleet`.

#### 13. `edge/shim/src/humanagi_shim/core.py`, `edge/shim/src/humanagi_shim/mapper.py`, `edge/shim/tests/unit/test_core.py`, `edge/shim/tests/unit/test_modules.py` (Modify)

*   **Proposed Changes:** (Technical Plan §12)
    - `core.py`:
      - remembers the monotonic time of its last stop hand-off;
      - when a new `EMERGENCY_STOP` latch gets an `error_id`, decides the reason once and stores it in the meta key `error_reason`;
      - in `_settle_gap`, when the robot was latched before the gap and still is, carries the stored `error_reason` to the new `error_id` instead of deciding again;
    - `mapper.snapshot` gains an `error_reason` keyword argument;
    - tests:
      - the reason is `stop request` when a stop was handed off within 30 s before the latch;
      - the reason is `other` when none was;
      - the reason stays `stop request` more than 30 s after the latch;
      - the reason is carried across a shim restart and across an agent reconnect.

#### 14. `services/api/test/link/shim-fixture.link.test.ts`, `services/api/test/link/support.ts`, `packages/robot-sim/src/shim-real-link.test.ts`, `.github/workflows/ci.yml` (Modify)

*   **Proposed Changes:**
    - `shim-fixture.link.test.ts`: also grants the fleet's person the operator role, writes a console session (as `support.ts`'s `operator()` does), and adds `cookie`, `context` and `siteId` to `link-test-out/robot.json` (mode 0600);
    - `shim-real-link.test.ts` (on the host): after the shim connects, sends through Nginx at `https://localhost:${HTTPS_PORT}`:
      - `end mission` (refused: no run);
      - `stop request` (accepted, then completed, the error latched with the reason "stop request");
      - `reset` naming that error (completed);

      and checks that the supported verbs in presence are the shim's four (`dispatch`, `end mission`, `stop request`, `reset`);
    - CI's `robot-link-stack` job: sets `HTTPS_PORT` and `NODE_EXTRA_CA_CERTS` (the dev CA) for that step.

**Gate for build phase 2:**
- as phase 1, plus the shim's tests on Python 3.8 and 3.10 and the `robot-link-stack` job;
- a manual check by the builder: run `pnpm dev`, create a tenant, run `pnpm dev:fleet -- --tenant "<name>"`, and confirm with the fleet read that the robots reach all eight activities and that the never-started robot reads as not connected.

### Build phase 3: the components

#### 15. `packages/design-system/src/components/RobotCard.tsx`, `KpiTile.tsx`, `Telemetry.tsx`, `StopButton.tsx`, `ProgressBar.tsx` (Create), their `.stories.tsx` (Create), `packages/design-system/src/assets/robot-silhouette.svg` (Create), `packages/design-system/src/reserved/tones.ts`, `packages/design-system/src/index.ts`, `packages/design-system/test/contrast-pairs.ts` (Modify), `docs/design-system/components/RobotCard.md`, `KpiTile.md`, `Telemetry.md`, `StopButton.md` (Modify), `docs/design-system/components/ProgressBar.md` (Create)

*   **Proposed Changes:** the five components of Technical Plan §10, under F-01's contribution contract:
    - tokens only; reserved colours through named treatments in `tones.ts`; contrast pairs registered;
    - each guideline gains what F-10 settles (RobotCard's task and alert lines, StopButton's outcome area and effect line, Telemetry's unknown form, the empty KpiTile), and `ProgressBar.md` is new;
    - stories for every state: the nine statuses, an unknown battery and link, the empty KPI, StopButton held and released early. No story for a person without `robots.command`: the command bar is hidden for them.

    The author makes the same guideline edits in the design system's claude.ai original (CLAUDE.md, "Reference material").

#### 16. `packages/design-system/src/stories/fixtures/synthetic/fleet.ts` (Create), `apps/console/src/pages/fleet/fixtures/synthetic/fleet.ts` (Create)

*   **Proposed Changes:** synthetic robots in every status, each file with the one-line synthetic header: one for the stories, one for the console's component tests (the design system exports no fixtures).

**Gate for build phase 3:** `pnpm test:e2e`'s Storybook tests with axe in both themes; `pnpm lint` (Stylelint, tokens only); `pnpm check:workspaces`.

### Build phase 4: the screens

#### 17. `apps/console/src/pages/fleet/FleetPage.tsx`, `FleetPage.test.tsx`, `fleet-api.ts`, `attention.ts`, `attention.test.ts`, `lease.ts`, `lease.test.ts` (Create)

*   **Proposed Changes:**
    - `FleetPage.tsx`: screen 01 (Technical Plan §7);
    - `fleet-api.ts`: the fleet query, the robot rows filled from it and refreshed with `?robotId=`, the coalesced reload and the 20 s re-read while visible (Technical Plan §4);
    - `attention.ts`: the order and the "Needs attention" rule (Goal 1);
    - `lease.ts`: a robot is online while `connected` and `now < onlineUntil`, with `now` corrected by the server-time offset;
    - `FleetPage.test.tsx`:
      - the CUJ 1 counts ("5 / 9 · 1 charging · 1 offline", "Needs attention" 2);
      - the order;
      - the tab split by role;
      - the site selector;
      - `truncated`;
      - grid and list parity;
      - every §9 empty state on screen 01;
      - the hidden actions;
      - "Live updates paused";
      - "never connected".

#### 18. `apps/console/src/pages/robot/RobotPage.tsx`, `RobotPage.test.tsx`, `robot-api.ts` (Create)

*   **Proposed Changes:**
    - screen 02 (Technical Plan §8), without the command bar (phase 5): the site from the fleet row, then the state read;
    - `RobotPage.test.tsx`:
      - no run, and a run with progress;
      - the error panel only when an error is latched;
      - every §9 empty state on screen 02;
      - the hidden tabs;
      - a robot not found.

#### 19. `apps/console/src/features.ts`, `apps/console/src/features.test.ts`, `apps/console/src/shell/feature.ts`, `apps/console/src/shell/registry.tsx`, `apps/console/src/shell/registry.test.ts`, `apps/console/src/shell/live.ts`, `apps/console/src/shell/live.test.ts`, `apps/console/src/shell/router.tsx`, `apps/console/src/pages/robots/RobotsPage.tsx`, `apps/console/src/pages/robots/RobotsPage.test.tsx`, `apps/console/e2e/shell/states.spec.ts`, `sites.spec.ts`, `keyboard.spec.ts`, `theme.spec.ts`, `users.spec.ts`, `tenants.spec.ts` (Modify), `apps/console/src/shell/LiveProvider.tsx`, `apps/console/src/shell/LiveProvider.test.tsx`, `apps/console/e2e/support/fleet.ts` (Create)

*   **Proposed Changes:**
    - `feature.ts`: `FeatureDescriptor` gains optional `children` routes (child paths with parameters, no nav item); `registry.tsx` builds them;
    - `features.ts`: the Fleet feature (`/fleet`, `fleet.view`, nav "Fleet", first in the main group) with the child `/fleet/$robotId`;
    - Fleet becomes the landing page for every `fleet.view` holder. Update the tests that assert the landing page or now land on Fleet: `features.test.ts`, `registry.test.ts`, and the shell specs `states`, `sites`, `keyboard`, `theme`, `users` and `tenants`. A new stub helper, `apps/console/e2e/support/fleet.ts` (`answerFleetApi(page)`, and a `routeWebSocket` stub for `/v1/live`), is used by every shell spec whose persona lands on Fleet;
    - `RobotsPage.tsx` calls `useWatchSites([siteId])`; the registry maps `robot.certificate.changed` to `["robots", siteId]` as well as the fleet query; `RobotsPage.test.tsx` checks that the event reloads the list;
    - `live.ts`:
      - the `LiveRegistry` type widens to the whole parsed event (a type change: the client already passes it);
      - a new `onStatus("live" | "paused")` option, fired on `ready` and on close;
      - a new `onSiteReload(site | null)` option, fired on `subscribed`, `revoked` and `resync` (null for a resync);
    - `LiveProvider.tsx`:
      - creates one `LiveClient` per signed-in tenant session, with the query client, the tab's tenant context and F-10's registry (wrapped with the 250 ms per-robot debounce);
      - starts on sign-in and stops on sign-out or a tenant switch;
      - coalesces `onSiteReload` into one reload of the fleet query (and, since F-11, the robot queries), 250 ms after the last call;
      - provides `useWatchSites(siteIds)` and `useLiveStatus()`;
    - `router.tsx`: `AppLayout`, the signed-in layout where the `me` context is available, mounts `LiveProvider`;
    - tests:
      - the per-robot keys and the debounce;
      - `onSiteReload` on `subscribed`, `revoked` and `resync`, and the coalesced reload on a burst of subscribes;
      - `onStatus`;
      - the provider's start and stop.

**Gate for build phase 4:** as phase 1, plus the console's component tests and the Playwright shell tests.

### Build phase 5: the command bar

#### 20. `apps/console/src/pages/robot/command-bar.ts`, `command-bar.test.ts`, `outcome.ts`, `outcome.test.ts`, `stop-prompt.ts`, `stop-prompt.test.ts`, `CommandBar.tsx`, `ResetConfirmation.tsx`, `CommandBar.test.tsx`, `ResetConfirmation.test.tsx` (Create), `apps/console/src/pages/robot/RobotPage.tsx`, `apps/console/src/pages/fleet/FleetPage.tsx` (Modify)

*   **Proposed Changes:**
    - `command-bar.ts`: the gates and the disabled reasons (Technical Plan §5);
    - `outcome.ts`: the server-state table and the sending tab's banner;
    - `stop-prompt.ts`: the reconnect prompt;
    - `CommandBar.tsx`:
      - End mission (labelled from the robot's declared effect, Goal 4), Reset and Stop;
      - lifetimes 30 s (Stop) and 10 s (End mission, Reset);
      - revisions per Technical Plan §5;
      - "Retry" with the same command ID, "Send a new stop" with a new one;
      - the command ID with a copy button;
    - `ResetConfirmation.tsx`: the confirmation in the error panel (Technical Plan §6);
    - `FleetPage.tsx` shows the prompt as the card's alert line, and counts it as needing attention;
    - tests:
      - every gate, with robots that support all verbs, some verbs, or have not reported yet;
      - every row of both tables;
      - the prompt's conditions (Technical Plan §5), including a robot whose activity is Paused, live updates paused, and a reconnected robot whose first status has not arrived;
      - the confirmation cleared on a new `error_id`, offline and reconnect.

**Gate for build phase 5:** as phase 4.

### Build phase 6: measures and review

#### 21. `apps/console/e2e/fleet/support.ts`, `status-latency.spec.ts`, `offline.spec.ts`, `commands.spec.ts`, `scale.spec.ts`, `packages/robot-sim/src/mission.ts` (Create), `apps/console/playwright.stack.config.ts`, `apps/console/package.json`, `pnpm-lock.yaml`, `packages/robot-sim/src/index.ts`, `services/api/test/link/support.ts`, `.github/workflows/ci.yml` (Modify)

*   **Proposed Changes:**
    - `support.ts`:
      - registers robots in the run's synthetic tenant through the `dev-fleet` container;
      - drives `SimRobot`s in-process with the setters;
      - decides whether a robot is online with `GET /v1/fleet?robotId=` through Nginx as the tenant admin (the database is not reachable from the host);
      - uses `syntheticMission`, moved from `services/api/test/link/support.ts` to `packages/robot-sim/src/mission.ts` and exported from `@humanagi/robot-sim`;
      - registers robots with `dev-fleet --robots 50` for `scale.spec.ts`, and `--robots 1` or `2` for the other specs;
      - stops and restarts `robot-link` through the Docker CLI on the host, with the restart in `finally`, serially;
      - commands are sent as the run's tenant admin, who holds `robots.command`;
    - the specs:
      - `status-latency.spec.ts`: Goal 2;
      - `offline.spec.ts`: Goal 3, including the robot that stays online for 120 s;
      - `commands.spec.ts`: Goals 5 and 6, including a second session;
      - `scale.spec.ts`: Goal 7, counting requests;
    - `playwright.stack.config.ts`:
      - the top-level `testMatch` gains `fleet/**`;
      - a `fleet` project with `dependencies: ["auth"]`;
      - a separate `fleet-latency` project for `status-latency.spec.ts` with `retries: 1` (Playwright sets retries per project);
    - `apps/console/package.json`: a dev dependency on `@humanagi/robot-sim`, with the lockfile;
    - CI: the existing `console-stack` job builds the `dev-fleet` image and sets `LINK_OUT_OWNER` before `pnpm test:stack`.

#### 22. `docs/designs/F-10-fleet-dashboard.md` (Modify), the PR description

*   **Proposed Changes:**
    - the build notes;
    - a screen review in both themes against `docs/screens/01-*` and `02-*` (layout, order, components and tokens). The reset confirmation and the empty states have no reference image and are reviewed against Technical Plan §6 and §9. The review is recorded in the PR description.

**Gate for build phase 6:** the definition of done holds.

### Definition of done

- Every goal's automated measure passes in CI, and the screen review (Goals 1 and 8) is recorded in the PR description.
- `/egm:egm-drift-report` on this design reports no drift that the build notes do not record.
- The claude.ai originals of the architecture document and the design system carry the edits from targets 3 and 15. The author makes these edits by hand; CLAUDE.md links the originals.

## Build notes

### Build phase 1: records and the data path (2026-12-18)

Built as planned (targets 1–9), with these choices and deviations:
- **New backlog item ID.** The scripted dev fleet is **F-43** (the next free ID), placed after F-10; the backlog's note on build order names it.
- **Supported verbs with no effect.** A verb whose declared effect is `COMMAND_EFFECT_UNSPECIFIED`, or a value v1 does not name, is stored with `effect: null`. A verb v1 does not name is dropped, and the first of a repeated verb is kept. A `Hello` that names no verb v1 knows stores `supported_commands` as null (not reported), not an empty list.
- **Maintenance reason** is stored only while `maintenance_active` is set, so a stale reason is never shown.
- **Hello's verbs** are written by the first presence write as given. If a robot became ready before its `Hello`, which F-08's Hello timer makes unlikely, the column is written as null.
- **The fleet row** carries the model as `{code, name}` and the latest stop as `latestStop`. The state read keeps F-08's `online` and `missionResult` beside the presence v2 fields. Both reads take `serverTime` from the database's clock (`SELECT now()`), the clock that sets `online_until`.
- **The progress CHECK** allows both progress columns to be null (never reported), as every other presence v2 column does.
- **The reset audit test** is in `services/api/test/robots/robots.int.test.ts`, not `test/db/commands.int.test.ts`: the copy happens in the HTTP route, and `commands.int.test.ts` tests the database layer without HTTP. A unit test of the same rule is in `src/routes/commands.test.ts`.
- **The permission matrix:** `GET /v1/fleet` answers 200 to every tenant role, 403 to a platform session and to a suspended member (no grants in effect), and 401 signed out.
- **Checks:** lint, typecheck and unit tests (api 439, robot-link 112, db 43); `test:db` 476; `test:link` 20 (F-08's link tests unchanged); the OpenAPI change is additive (one new path, `/v1/fleet`; no field removed or changed); `check:docs`, `check:migrations`, `check:audit-migrations`, `check:live` and `check:workspaces` pass.

### Build phase 2: the dev fleet and the shim (2026-12-18)

Built as planned (targets 10–14), with these choices and deviations:
- **The scene's folder.** The scene is `packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json`, not `fixtures/synthetic/dev-fleet.json`: the conformance runners (robot-sim's and the shim's) read every JSON file in `fixtures/synthetic/` as a scenario. Its `mission` is `../example-mission.json`; the robots hold the file under its base name. The scene names a state per robot (`idle`, `charging`, `navigating`, `running`, `paused`, `error`, `maintenance`), with optional battery, charging, link, maintenance reason and error.
- **`robot-sim` fixes found on the way:**
  - `startManualRun` now schedules the run's steps. Before, a manual run advanced only after another change rescheduled it.
  - A run is tied to its run ID: `setActivity` clears the run ID, so a robot set to NAVIGATING without a run is never stepped through a mission, and can be set back.
  - Skip POI keeps a guide robot in GUIDING.
- **`onRunEnded`.** `SimRobot` gains an `onRunEnded(result)` option, called when a run ends on its own. The dev fleet uses it to start a running robot's mission again after `DONE` (not after a stop or end mission). The paused robot is paused once it has reached its first waypoint (polled every 100 ms).
- **The registration script** (`services/api/scripts/dev-fleet.ts`):
  - writes `sites.site.created` when it creates the site;
  - reuses a robot and its certificate when `/out` still holds the files. A robot whose files are gone gets a new certificate, ending the old one as superseded, with `superseded_certificate_id` in the audit row.
  - `seedRobotWithCertificate` now also returns the token ID, and its certificate part is `seedCertificate`, which the script uses for a new certificate.
- **`dev-fleet.sh`** drops the `--` that pnpm passes through, creates `certs/dev-fleet/` from the robot-link-test CA when an older dev folder lacks it, and with `--robots` stops after registering (it starts no robots).
- **The shim's reason** is stored in the meta key `error_reason` and cleared with the error. The reason is carried across a gap only when the same EMERGENCY_STOP latch spans it (latched in EMERGENCY_STOP before and after). `mapper.snapshot`'s `error_reason` keyword is optional; without it the F-41 mapping applies.
- **The host test** reads the session from `robot.json` (mode 0600, narrowed on every run) and polls each command's state and the state read through Nginx. The shim's supported verbs are checked in presence (`dispatch`, `end_mission`, `reset`, `stop_request`).
- **Manual check:** `pnpm dev:fleet -- --tenant "Tenant A (synthetic)"` registered 12 robots with 12 certificates, 12 `robots.robot.registered` and 12 `robots.certificate.issued` audit rows, and the site. Eleven robots connected, and presence reached all eight activities, with mission name, progress, error reason, maintenance reason and the supported verbs. The never-started robot had no presence. A second run reused all 12 robots and issued no certificate.
- **Checks:**
  - lint, typecheck and unit tests (robot-sim 138, api 439);
  - the shim: ruff, mypy, 60 unit tests, 14 integration tests and the 14 conformance scenarios through the shim (Python 3.12 locally; CI runs 3.8 and 3.10);
  - `test:db` 476 and `test:link` 20. The first `test:link` run failed F-08's scale test at 180 telemetry rows a second against 190, on a loaded laptop; the rerun passed, and phase 2 does not change telemetry.
  - the host shim test (stop, reset and end mission through Nginx);
  - the docs, migrations, audit-migrations, live-events and workspace checks.


### Build phase 3: the components (2026-12-18)

Built as planned (targets 15–16), with these choices and deviations:
- **The silhouette is a component, not an `.svg` file.** `RobotSilhouette.tsx` draws a generic legged robot in `currentColor` (`text-muted` on `bg-raised`), so it follows the theme. A static asset cannot take theme colours. (Build phase 6 later added `src/assets/robots/` for the robot images; the silhouette stays as the fallback.)
- **New theme names** in `theme.css`:
  - `rounded-pill` (the `radius-pill` token);
  - `ring-hf-accent` (the selected card);
  - `bg-hf-sev-critical-tint` and `bg-hf-sev-warning-tint` (the severity at 12 %, as screen 01's alert lines).
- **New reserved treatments** in `tones.ts`, each listed in CONTRIBUTING's table with its guideline line:
  - `batteryLevel` (Telemetry);
  - `stopAction` (StopButton);
  - `kpiBadDelta` (KpiTile);
  - `robotAlert` (RobotCard's alert line: a latched error in `sev-critical`, the "send a new stop" prompt in `sev-warning`).
- **New contrast pairs**, all passing in both themes: the battery fills and the progress fill on `bg-raised`, signal bars, StopButton's label, border and fill, the alert lines' text and icons on their tints, the selected ring and the model code.
- **Icons:**
  - StopButton uses `circle-stop`;
  - the alert line uses `octagon-alert` for an error (the Error status's icon, for an error) and `triangle-alert` for the prompt;
  - "charging" is said in the battery's accessible name, not shown with `battery-charging`, which belongs to the Charging status;
  - the offline signal uses `wifi-off`, as Telemetry.md already sanctioned.
- **StopButton** takes `effectLine` and an `outcome` slot. The hold fill is a 4 px bar along the bottom, so the label's contrast never depends on the fill. A click or a single key press sends nothing, and leaving the button, releasing early or unmounting cancels.
- **RobotCard** takes `renderLink`, as SideNav does, so the console passes its router's link.
- **Telemetry** exports `batteryBand` and `signalBars` for the console's list view.
- **The screen** has no media panel on its cards; RobotCard.md does, and the guideline outranks the screens (CLAUDE.md, "Source of truth"), so the card keeps it.
- **The console fixture** (`apps/console/src/pages/fleet/fixtures/synthetic/fleet.ts`) is untyped data in the `GET /v1/fleet` shape. Build phase 4 types it with `fleet-api.ts`. Besides the nine statuses it has a never-connected robot, an expired lease and an expired stop on a robot back online.
- **Prettier run inside the package** reformatted the generated token copy, as CONTRIBUTING warns; the copy was restored and `check:docs` passes.
- **Checks:**
  - lint (ESLint and Stylelint), typecheck, `check:workspaces` and `check:docs`;
  - design-system unit tests 223 (contrast and colour coverage);
  - the Storybook tests with axe in both themes (224, including the 21 new stories per theme);
  - design-system component tests and the console's 66 unit tests.
- **The claude.ai original** of the design system needs the same guideline edits (RobotCard, KpiTile, Telemetry, StopButton, the new ProgressBar, and CONTRIBUTING's table); the author makes them by hand.

### Build phase 4: the screens (2026-12-18)

Built as planned (targets 17–19), with these choices and deviations:
- **New files beyond the plan:**
  - `pages/fleet/view.ts`: a row's status, task line, alert line and "Updated" text, shared by both screens;
  - `pages/fleet/use-now.ts`: a 1 s clock for the lease timers and "Updated N s ago";
  - `pages/robot/stop-prompt.ts` with its test, from build phase 5, because the attention order needs the prompt now. Phase 5 uses it as is.
- **The live client in tests.** `LiveProvider` takes a `createClient` factory, and the router passes it on (`createLiveClient`). `renderApp` passes `test/fake-live.ts`, which opens no socket and lets a test report a status, reload a site or deliver an event.
- **`LiveProvider`:**
  - counts watches per site and passes one watch per site to the client, so a page's watch made before the client exists is kept;
  - `watch` is stable, so a status change resubscribes nothing;
  - the live client reports "paused" on every close, and "live" on ready.
- **Child routes** are siblings of their feature's route under the shell, so the fleet page is not the dashboard's layout. A child's path must be under its feature's path, and child paths count in the duplicate check. The nav highlights Fleet on `/fleet/…` by its existing prefix rule.
- **Each card's row** is a query of its own (`useQueries` over `["fleet-robot", id]`, never stale until invalidated). The fleet read fills every row, so the page counts and orders from the rows the live events refresh.
- **The re-read** uses TanStack Query's `refetchInterval` (20 s), which pauses while the tab is hidden.
- **`PageHeading`** gains a `display` option, for screen 01's display-size title (CLAUDE.md §20.2).
- **The site selector** is a `Field` labelled "Site" around `Select`, which takes no `aria-label` of its own.
- **The keyboard spec** starts its Tab walk from the body, because Fleet's controls follow the focused heading. The shell specs whose persona lands on Fleet (`states`, `keyboard`, `theme`) use `e2e/support/fleet.ts`; `sites`, `users` and `tenants` open their own pages and needed no change.
- **The Robots page** watches its site; a certificate change reloads its list.
- **Checks:**
  - lint, typecheck, `check:docs`, `check:migrations`, `check:audit-migrations`, `check:live` and `check:workspaces`;
  - unit tests (console 87);
  - the console's component tests (121, both themes);
  - the Playwright shell tests (45, rebuilt first);
  - `test:db` 476 and `test:link` 20. The first `test:link` run failed `telemetry.link.test.ts`'s setup: a robot not online within 20 s right after another suite restarted `robot-link`. The rerun passed; phase 4 changes no server code.

**After build phase 4, CI (`807698c`):**
- the image test's first-load measure lands on Fleet now, so it answers the fleet read and the live socket and waits for the Fleet heading (median 1,864 ms locally);
- the Keycloak pages' light-theme sign-out confirmation once showed the dark theme. The test now waits for the console's landing page after the sign-in before opening the logout page. The cause was not reproduced locally (the test passed every time); waiting removes the only new timing in that test.

### Build phase 5: the command bar (2026-12-18)

Built as planned (target 20), with these choices and deviations:
- **`stop-prompt.ts`**, and the prompt on the card and in the attention count, were built in phase 4. Phase 5 adds the prompt on screen 02: a notice with "Send a new stop".
- **"Send a new stop"**, from the prompt or from an expired stop's outcome, opens a confirmation (a confirm step, rule 3) and sends a stop with a new command ID. The bar's Stop is still the 600 ms hold.
- **One sender** (`useSendCommand`) serves the bar and the reset confirmation. It keeps this tab's banner per verb and its request, so Retry sends the same body with the same command ID. Any answer refreshes the state read.
- **A fourth banner, "refused".** A refusal other than 503 or 429 (400, 403, 404, 409) reads "<Verb> not sent: the server refused it", without Retry. "Not sure the request arrived" is kept for no answer at all.
- **The command ID** shows with a "Copy command ID" button built on the design system's `Button`. The design system's `CopyButton` is internal (no guideline or stories), so it was not exported.
- **The reset confirmation** opens in the error panel when the bar's Reset is pressed. The box is keyed by the error and the connection it was ticked for, and cleared when the robot goes offline. The checkbox's label is a `<label>` around it, so its accessible name is the sentence.
- **The reset's outcome** shows under the bar's Reset. A refusal for revision mismatch names the error now latched.
- **Checks:**
  - lint, typecheck and `check:docs` / `check:workspaces`;
  - unit tests (console 99: the gates and both tables);
  - component tests (149, both themes: the bar's gates, requests, outcomes, banners and Retry, the new stop, the prompt, and the confirmation's life);
  - the Playwright shell tests (45, fresh build);
  - `test:db` 476 and `test:link` 20.

### Build phase 6: measures and review (2026-12-18)

Built as planned (targets 21–22), with these choices and deviations:
- **The specs** are in `apps/console/e2e/fleet/` and run in the `fleet` and `fleet-latency` projects of `playwright.stack.config.ts`, after `auth`.
  - Robots are registered for the run's tenant by the `dev-fleet` container (`--robots n --prefix p --site "Fleet e2e"`, with `LINK_OUT_OWNER` passed by the support code).
  - SimRobots run in the test process against robot-link on the host port.
  - Online is read from `GET /v1/fleet?robotId=` through Nginx.
  - CI builds the `dev-fleet` image in its own step, and the `console-stack` job's limit goes from 25 to 40 minutes.
- **robot-link "stopping" is a freeze** (`docker compose pause`), not `docker compose stop`. A clean stop lets robot-link mark its robots disconnected on the way out, so Offline showed 18 ms after the stop and the 60 s lease went untested. A frozen robot-link renews nothing and writes nothing, as a crash or a hang would. The spec also checks that Offline does not appear sooner than 25 s.
- **Bounds:** each Offline bound adds Goal 2's 5 s for the change to reach the screen: 25 s for a dropped link, 70 s for robot-link frozen.
- **Measured on the dev stack** (all within their bounds):
  - status latency p95 356–366 ms over 20 changes;
  - Offline after a dropped link 14.5–15.1 s;
  - Offline after robot-link froze 60.5–60.7 s;
  - a quiet robot stayed online for 120 s;
  - at 50 robots: 5 fleet reads in 60 s, no robot read more often than it had events (75 reads for 145 events), and battery changes on screen in 350–377 ms.
- **A robot-link bug found by the screen review.** Presence writes ran concurrently, so a robot's earlier snapshot could commit after a later one. SIM-06 stayed "idle" in presence while it reported "navigating", and the unchanged snapshots that followed wrote nothing. `DbPresence` now chains each robot's writes, and a failed write forgets the last snapshot so the next one is written in full. Two unit tests cover it. This is an F-08 behaviour fix with no contract change.
- **`syntheticMission`** moved to `packages/robot-sim/src/mission.ts`; the link-test support re-exports it.
- **Robot images on the cards (the author's request).** RobotCard shows the image of its model code instead of the silhouette, which stays as the fallback. The images are in `packages/design-system/src/assets/robots/`, with a README of their sources, and are bundled with the console.
  - **Sources:** the design system's A2 and G1 images, and Unitree's Go2-W product card image from unitree.com.
  - **The A2-W** uses the A2 image (the legged A2) until an A2-W image is supplied.
  - **The media panel** now follows the design system's: 200 px tall and full-bleed, the image up to 148 px high, the top padding 48 px on the token grid where the original has 44 px.
  - **Deviations recorded:** this replaces "neutral silhouette until input 11" (Technical Plan §10) and "stored with the model in the catalogue" (robot-images.md) for now.
  - **Still open:** Unitree's permission (CLAUDE.md, open questions).

**Screen review** (both themes, the dev fleet scene for the stack run's tenant, against `docs/screens/01-*` and `02-*`; layout, order, components and tokens):
- **Screen 01** matches the reference's structure:
  - the display title with "N robots · sites · live", the site selector, four KPI tiles, the tabs with counts, and the grid/list toggle;
  - attention order (Error, then Offline, then by name), the open-alarms and upcoming-missions panels, and status chips, battery, signal and "Updated" in tokens in both themes.
  - **Recorded differences:**
    - the grid fills three columns at 1440 px where the reference shows two (the grid is fluid);
    - the cards keep RobotCard.md's media panel, which the reference omits (the silhouette at the time of the review; the robot images since);
    - "Live map" and "New mission" are hidden, and the alarm and mission panels and tiles are empty, until F-14, F-18 and F-22;
    - task lines show waypoint progress, not POI progress, until F-18.
  - **Fixed during the review:**
    - the side panels' empty descriptions no longer repeat their titles;
    - a robot moving without a run reads "Moving · no mission".
- **Screen 02** matches:
  - the title with the status chip, model and role, telemetry, and the command bar beside the title, with Stop at the end, its hint and its effect line, and Overview as the only tab.
  - **Moved during the review:** the command bar, from its own row into the header row, as in the reference.
  - **Recorded differences:** the map is an empty panel until F-14; POIs, captures and the sensor platform are empty until F-15, F-12, F-20 and F-11; "Return to dock" is "Return to mission home", from the robot's declared effect.
  - **Reviewed against Technical Plan §6 and §9, which have no reference image:**
    - the error panel: the reason and time first, the robot's message "reported by the robot", the hold line;
    - the reset confirmation: the checkbox sentence, and Reset disabled until it is ticked;
    - the empty states.
- **No PR:** commits go straight to `develop`, so the review is recorded here instead of in a PR description.

**Checks:**
- lint, typecheck and every unit suite;
- `check:docs`, `check:migrations`, `check:audit-migrations`, `check:live` and `check:workspaces`;
- `test:db` 476 and `test:link` 20;
- the console's component tests (149) and shell tests (45, fresh build);
- the full stack suite (32: auth, Keycloak and the fleet measures).

### After the drift report (2026-12-18)

`/egm:egm-drift-report` on this design found two High, one Medium and two Low items. All are fixed:
- **Screen 02 re-reads the robot's row every 20 s while visible** (`useFleetRobot(id, { reread: true })`). Before, the dashboard read it once and then only on live events, so a quiet, healthy robot turned Offline about 60 s after the page opened. Screen 01's rows keep no interval of their own: the fleet query's 20 s re-read refills them.
- **Screen 02 says "Live updates paused"** while the live socket is down, as screen 01 does.
- **Tests:**
  - a unit test of the two query settings (`fleet-api.test.ts`);
  - one component test per screen that waits out a real 20 s interval and checks the read happens again (one theme each, for time);
  - a component test of screen 02's paused notice;
  - the 120 s online test watches screen 02 in a second tab at the same time as screen 01;
  - the latency spec measures five changes on screen 02 too (each within 5 s).
- **The design text** that still promised a silhouette until input 11 (Non-Goals, Technical Plan §10, Risks, two build notes) now names the robot images and the open permission.
- **CI:** `telemetry.link.test.ts` failed twice in CI, and once locally before build phase 6, waiting 20 s for a new robot right after the outage test. After a 2-minute outage robot-link's event listener reconnects with up to 30 s of backoff, and only then reloads the certificate list that names the new robot (ADR-0045). The test now waits up to 60 s.
- **CI, F-08's scale test:** it counted exactly 180 telemetry rows a second against a floor of 190, twice in CI and once locally. robot-link writes each second's samples on its next 1 s tick, timestamped with the pose's time, and the test counted the moment its 10 s window ended, so the window's last second was usually not yet written. It now waits two ticks before counting.
- **CI, the shim's conformance scenarios:** `mission-run.json` and `event-replay-after-restart.json` each missed their MISSION_STARTED event once on a CI runner, passed on a re-run, and never failed in six local runs. This predates F-10 (once in F-08's drift fixes). The cause is not yet found.
--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. 

- **Corrected: the points of interest panel.** The §9 table names F-15 as the item that fills the robot dashboard's "Points of interest" panel. F-15b built POIs but moved the panel to F-18 (F-15b review decision F15b-R5), so it still shows "No points of interest yet."

## Note (2027-01-02, F-18b)

- **Points of interest panel.** The robot dashboard's panel is no longer an empty state: it shows the robot's newest dispatched run, linked to its run page, with "POI n of m" and the PoiProgress list (F-18b §10). A robot with no dispatched run shows "No dispatched run yet.".
- **Progress has a unit.** `ProgressSchema` gains `unit` (`waypoint` or `step`; a NULL row reads as `waypoint`). The fleet card's task line and the Current mission bar say "step n of m" / "Step n of m" for robots that count mission steps (the shim), else "waypoint n of m" as above.
- **Validity.** A report of 0 of 0 is stored as no progress; presence keeps the counts' clamping, and its unit is one of the two words.
