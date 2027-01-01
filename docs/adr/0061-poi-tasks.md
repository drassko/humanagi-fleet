# ADR-0061: POI tasks: implicit per slot, map-versioned settings

- **Status:** Accepted
- **Date:** 2026-12-31
- **Decision log:** — (refines D-15 and D-23; records decisions of its own, listed below)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-15d](../designs/F-15d-poi-tasks.md) (F15d-D1 to F15d-D14)

## Context

F-15b gave each POI an aim: where the robot looks and which slots of its sensor platform type capture
there ([ADR-0057](0057-poi-aims.md)). It did not say how each sensor captures. Today's robots use
their own defaults; the real mission files carry no capture parameters. A thermal reading depends on
its emissivity, and today's robots already accept emissivity, transmissivity and reflected
temperature per capture. F-18 needs, for every capture it sends, a sensor action and parameters that
are reviewed, audited and the same for every run of a map version. Sensor types are descriptors with
POI- and run-scoped actions and typed parameters ([ADR-0015](0015-sensor-descriptors.md)).
Descriptor versions are immutable; a minor may add defaulted parameters, widen bounds and change
unconfirmed values. Today's robots set the thermal range once per run, at about 20–25 s per switch,
though the descriptor lists it on the POI action.

## Decision

1. **Every capturing slot has an implicit default task**: its sensor type's single POI action with
   the descriptor's defaults. A task is identified by (POI id, slot) and is not a separate record.
   A descriptor minor may not add a POI action to a sensor type that already has one; a second POI
   action needs a new major, so the default action of a stored POI never changes under it.
2. **Capture settings are versioned with the map.** The draft stores only changed values per
   capturing slot (`DocPoi.tasks`, required on every POI; an older editor's save is refused). At
   publish, `app.map_pois.tasks` stores, for every capturing slot, the action, the changed values,
   the full effective values (defaults applied, run-level parameters left out) and the descriptor
   version they came from. Versions published before F-15d have no entries, meaning the robot's
   own defaults. Run-level parameters (today only the thermal range) are left out of POI settings
   until F-18 makes them a route or run setting and corrects the descriptor.
3. **The editing split.** Site managers and tenant admins set capture settings, in the map editor.
   Analysts correct the interpretation of captures already taken (radiometric corrections) in
   F-22, outside map versions, beside thresholds.

Checks run in the console and the api from one shared module: wrong types, unknown and fixed
parameters, unset parameters without a default and `reject` bounds block; `clamp` bounds and values
under unconfirmed fields warn. No task finding is inheritable. Which version supplies settings at
dispatch, and whether F-18 sends the effective values or only the changes, is F-18's decision.

## Options considered

### Option A — Implicit tasks per slot, changed values in the draft, effective values per version (chosen)

- Pros: nothing can disagree with the aim; the draft keeps intent; a version says exactly what is
  sent, and which descriptor version explains it.
- Cons: a new descriptor minor can change effective values at the next publish (accepted as a
  risk; minors only add defaulted parameters or change unconfirmed values).

### Option B — A separate list of tasks per POI

- Pros: the backlog's first wording; explicit.
- Cons: a second list beside the aim can disagree with it; most entries would copy defaults.
- Why rejected: F15d-D1.

### Option C — Settings outside map versions, editable by analysts

- Pros: change at any time without a publish.
- Cons: what the robot is sent would not be reviewed, audited or stable per version.
- Why rejected: F15d-D3.

### Option D — The thermal range per POI

- Pros: what the descriptor lists.
- Cons: today's robots set it per run; a per-POI value would promise what no robot does.
- Why rejected: F15d-D2.

## Consequences

**Positive**

- F-18 reads the effective values from the version and needs no descriptor logic.
- New sensors with parameters need only their descriptor (D-15).

**Negative / costs we accept**

- Effective values can change with a new descriptor minor at the next publish; each entry records
  the descriptor version.
- A sensor type needs a new major to gain a second POI action.

**Follow-up work**

- F-18: the dispatch rule, `params` versus `effective`, the thermal range as a run setting, the
  visual camera's run session.
- F-22: thresholds keyed by (POI id, slot); analysts' radiometric corrections.

## Revisit when

- A sensor needs two POI actions, or settings per aim step.
- A minor would add a parameter today's robots act on.
- F-18 settles the dispatch rule.

## Amendment from the 2026-12-31 drift report

Item 1's limit is enforced by descriptor validation, not by the minor-version rule: a sensor type has at most one `scope: poi` action in any version, so `validateDescriptor` refuses a second one whatever the version (a minor-version check could never see a valid descriptor with two). A sensor that needs two POI actions waits for a later item that adds the choice between them. Nothing above is rewritten.

## Amendment from F-18a (2027-01-01)

F-18a settles the open items: a dispatch sends each capture's `effective` values (bare entries for versions published before F-15d), the run stores what was sent, and the thermal range is a run setting chosen at dispatch from the major-1 descriptor's parameter; a sensor's run session (today the visual camera's `start` and `stop`) opens at the start and closes at the end when a stop uses it ([ADR-0062](0062-mission-delivery-behind-the-shim.md)). The descriptor's new major is the backlog item "Thermal descriptor 2.0". Nothing above is rewritten.

## References

- [F-15d design](../designs/F-15d-poi-tasks.md), Technical Plan §2–§6
- [ADR-0015](0015-sensor-descriptors.md), [ADR-0057](0057-poi-aims.md)
- Architecture Design Document, Inspection task
