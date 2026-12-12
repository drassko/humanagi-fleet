# Feature designs (EGM)

Approved per-feature designs from the EGM workflow, one file per backlog item: `<item-id>-<slug>.md`, for example `F-08-robot-link.md`.

- **Full items** save the approved design document from `/egm:egm-draft` and `/egm:egm-review`.
- **Lite items** save the approved `egm_lite_checklist.md` from `/egm:egm-lite`, and save it again after the diff review if the checklist changed.

- A design refines the Architecture Design Document (`../architecture/architecture-design.md`) for one feature; it may not contradict it or the ADRs without a new ADR.
- Each design cites the architecture sections, decisions (D-xx) and backlog acceptance criteria it covers.
- Only designs approved by a person are saved here. Drafts and concept briefs stay out of `main`.
- Run `/egm:egm-drift-report` on this folder after each milestone.
- Files named `RFC-<slug>.md` are brainstorm briefs published for team feedback. They are not approved backlog-item designs, and the drift report skips them.
