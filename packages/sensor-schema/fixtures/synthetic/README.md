# Synthetic descriptor fixtures

Synthetic test data (CLAUDE.md §5.2): invented descriptors for parser, validation and compatibility tests. IDs are `synthetic.*` and the vendor is `Synthetic`; none of these describes real hardware. Real sensor values are only in `../../descriptors/`, from `docs/inputs/sensors/`.

- `<case>.yaml` with `<case>.expected.json`: a single file and the stage (`parse` or `validate`) that refuses it.
- `<case>.stored.yaml` (and `<case>.stored2.yaml`), `<case>.incoming.yaml` with `<case>.expected.json`: a compatibility case and its result.
- F-12 (RD9): `added-unconfirmed-output`, `newly-unconfirmed-existing` and `reordered-unconfirmed-existing` check that a minor version may mark only an element it adds as unconfirmed.
- F-15d (F15d-D10): `run-action-added` checks that a minor version may add a run action.
- F-15d (F15d-D10): `two-poi-actions` checks that a sensor type has at most one `scope: poi` action, whatever its version.
