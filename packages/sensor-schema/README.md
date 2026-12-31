# @humanagi/sensor-schema

Sensor descriptors: new sensors are added by descriptor, not by code (D-15, [ADR-0015](../../docs/adr/0015-sensor-descriptors.md)). Design: [F-11](../../docs/designs/F-11-sensor-registry.md).

## The three levels

1. **Sensor type** (`kind: SensorType`): one descriptor per sensor model. It lists the model's actions with typed, bounded parameters, and its outputs with data kind, measurement unit and viewer.
2. **Sensor platform type** (`kind: SensorPlatformType`): the slot layout one robot model carries, its pan-tilt actuators and each slot's mount.
3. **Sensor units and sensor kits**: the physical hardware. They live in the database, not here (F-11, Technical Plan §4).

## Contents

| Path | What it is |
| --- | --- |
| `schema/` | JSON Schema 2020-12: the descriptor envelope, both kinds, and the assignment snapshot |
| `descriptors/` | The launch descriptors, written from `docs/inputs/sensors/`. Releases own these IDs |
| `legacy-bindings.json` | Each sensor type's name in today's robot software (`sensor_type`). Retired with the last shim |
| `src/` | Parse (`parseDescriptor`), validate (`validateDescriptor`), hash (`descriptorSha256`) and compare (`compareVersions`, `planImport`). No file system access |
| `src/node.ts` | Node only (`@humanagi/sensor-schema/node`): `LAUNCH_DESCRIPTORS_DIR` and `loadDescriptorDir` |

## Versions and compatibility

A stored version never changes; it is identified by ID, `MAJOR.MINOR` version and SHA-256 over RFC 8785 canonical JSON. A new minor version of an ID may only:

- widen bounds;
- add optional parameters with defaults;
- add outputs, actions, analysers or robot models (a sensor type has at most one `scope: poi` action in any version, checked by validation, so a POI's default capture action never changes under it: F-15d, F15d-D10);
- change `source`, `controlUnit`, an action's `durationS`, or an output's `viewer` or `format` (only at those places: a parameter with one of these names follows the other rules);
- change a value under an `unconfirmed` pointer; removing the pointer confirms it. Nothing under an unconfirmed pointer may be removed.
- mark as unconfirmed an element it adds itself, such as a new output (F-12, RD9); an element that already existed can't become unconfirmed. Keyed arrays are matched on their key, so reordering doesn't count as adding.

Anything else needs a new major version. An import batch holds at most one file per ID.

A viewer must fit its output's data kind: `thermal` only for `thermal_image`, `value` only for `scalar`, and `download` only for `file`, which always uses it. A release that adds a schema field extends this list in the same change.

## Adding a sensor type

Launch descriptors ship with a release. An operator adds a new sensor type on a running install with an ID that starts with `local.`:

```bash
cat local.acme-camera.yaml | pnpm catalogue:import -- --file -
```

IDs without `local.` belong to releases, so an operator's import can never collide with a later release.

## Values that are not in the inputs

Every descriptor value comes from `docs/inputs/sensors/` or is a design value marked in the design's §3. A value the inputs do not give is stored as null or as the best stated value, and its JSON Pointer is listed in `unconfirmed`.

## Fixtures

Synthetic test data only, under `fixtures/synthetic/` (CLAUDE.md §5.2); its README says so. Real sensor values are only in `descriptors/`.
