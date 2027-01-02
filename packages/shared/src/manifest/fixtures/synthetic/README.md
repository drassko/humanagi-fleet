# Synthetic run manifests

Synthetic test data (CLAUDE.md §5.2): made-up runs, POIs and checksums, no real robot or site. JSON has no comment syntax and the schema refuses unknown fields, so this README is the files' synthetic header.

| File | Case (design §2) |
| --- | --- |
| `valid-first.json` | A run's first manifest: one image |
| `valid-append.json` | `valid-first` plus two images and a skipped POI (row 5, append) |
| `valid-final.json` | `valid-append` plus an image, a `lost` entry for `img-0003`, and `final` |
| `conflict-changed.json` | `valid-append` with `img-0001`'s size changed (row 2) |
| `conflict-lost-verified.json` | `valid-append` plus a `lost` entry for `img-0001`, which a test stores as verified (row 2) |
| `invalid-metadata.json` | One image whose `metadata` is over 2 KiB (refused by `validateManifest`) |
| `poi-refs.json` | Manifest `poi` references and their parse (F-18b §3); read by the TypeScript parser tests and the POI-link sweep test |

The 1,001-entry manifest for the run limit (row 3) is built in `manifest.test.ts` rather than stored.
