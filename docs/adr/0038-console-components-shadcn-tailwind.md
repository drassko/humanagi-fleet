# ADR-0038: Console components on shadcn/ui and Tailwind

- **Status:** Accepted
- **Date:** 2026-12-13
- **Decision log:** D-38 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Refines:** ADR-0007 (what the React console's components are built and styled with)

## Context

ADR-0007 chose React, TypeScript and Vite for the console but not what its components are built on. CLAUDE.md §20 fixes the visual rules: design tokens only (rule 21), reserved status and severity colours always paired with an icon and a word (rule 22), two equal themes never mixed (rule 23), 4.5:1 text contrast, keyboard reach for every command, and axe checks in both themes.

The M1 screens (users and roles, invitations, sites, tenants) need components whose behaviour is hard to get right by hand: a combobox with single and multiple selection over about 400 timezone names, a select with typeahead, menus, modal dialogs that trap and return focus, and tooltips. Each follows a WAI-ARIA pattern, and screen readers announce those patterns differently.

Until F-01 the design system was documentation (`docs/design-system/`): tokens, component guidelines and reference CSS with an `hf-` class convention. The full design, with its review, is [`docs/designs/F-01-design-system.md`](../designs/F-01-design-system.md).

## Decision

**Components.** `packages/design-system` builds the console's components on **shadcn/ui** (CLI 4.24, style `base-nova`) over **Base UI** (`@base-ui/react` 1.9), styled with **Tailwind CSS v4**. Base UI supplies keyboard, focus and ARIA behaviour. The shadcn CLI copies component source into `src/components/ui/`; we own it from then on. Public components wrap those parts with typed props; domain components later items need (AlarmRow, RobotCard, MapMarkers) are written by hand under the same rules.

**Our token names only (T2).** Tailwind's theme exposes only our tokens, under an `hf-` prefix, each in the namespace of its own role: `bg-hf-surface` exists, `bg-hf-primary` (a text colour as a background) does not. Tailwind's default palette, shadows and font sizes are cleared, and no shadcn colour name exists. Spacing utilities are allowed only on the token steps. Arbitrary values are banned in utilities that carry a design value (colour, spacing, type, radius, shadow); layout and size values (grid templates, `calc()` sizes) are allowed.

**Getting shadcn code in.** `shadcn add` runs only through a wrapper that restores the dependency files afterwards and keeps already committed parts. A checked-in codemod then rewrites shadcn's classes to ours, Prettier formats the result, and small patch files hold one-off hand fixes. The pipeline (`shadcn:prepare`, `shadcn:add`, `shadcn:codemod`, `pnpm format`, `shadcn:patch`) reproduces `src/components/ui/` byte for byte. Every `shadcn add` diff is reviewed as third-party code. `catalogMode: strict` keeps pinned versions.

**Reserved colours.** `src/reserved/tones.ts` is the only TypeScript file that may contain status or severity classes; each entry cites the guideline line that sanctions it. Lint enforces it in the package and the console. The error **Notice** may use `status-error` text and icon, with Field's error treatment as the precedent (R3).

**Tokens (R2).** The package holds a generated copy of `docs/design-system/tokens.css`, checked by `pnpm check:docs`, so it never reads outside its own folder.

**Tests (T3, R4).** Storybook 11 is the gallery. `@storybook/addon-vitest` runs every story in Chromium (Vitest browser mode, Playwright as provider) in both themes, with its `play` function and axe. A unit test checks every registered colour pair's contrast in both themes from the token file, and a coverage guard fails when a colour is used with no registered pair. The console's end-to-end tests (F-02 on) use Playwright Test; `pnpm test:e2e` runs both.

## Options considered

### shadcn/ui on Base UI, Tailwind v4, codemod (chosen, T1 and R1)

- Pros: Base UI behaviour for every M1 pattern, including a multiple-selection combobox; ready component structure; `shadcn add` for generic parts later items may want (date picker, toast, sheet, popover); Tailwind's way of working.
- Cons: the costs under Consequences.

### Native elements, no library (T1-B)

- Pros: no dependency and the smallest bundle; native `<dialog>`, the Popover API and anchor positioning cover dialogs, menus and tooltips.
- Cons: the combobox and multi-select patterns would be ours to build and keep working across screen readers.
- Why rejected: Base UI supplies that behaviour for the components every M1 screen depends on.

### React Aria Components (T1-C)

- Pros: covers every M1 pattern, with internationalisation.
- Cons: a 7.4 MB install, its own API conventions, and it dictates markup.
- Why rejected: shadcn's Base UI variant covers M1 and gives later items a copy-into-the-repository workflow.

### Base UI with hand-written `hf-` CSS, shadcn read once as a reference (T1-D)

- Pros: no Tailwind, codemod, scratch file or convention change; the Keycloak pages could share the CSS.
- Cons: about 20 components' CSS by hand; no shadcn workflow for later items.
- Why rejected: at review (R1), after the full cost table, Tailwind's way of working and the shadcn parts later items may want outweighed the costs.

### Tailwind with shadcn imported once, no CLI afterwards (T1-E)

- Pros: removes the codemod, patches and registry drift.
- Cons: keeps every Tailwind rule; later items adapt shadcn parts by hand.
- Why rejected: later items keep `shadcn add`.

### Radix UI primitives (T1-F)

- Why rejected: no combobox, so the hardest M1 component would still be built by hand.

### Map shadcn's variable names onto our tokens (T2-B)

- Pros: `shadcn add` output needs no class edits.
- Cons: two vocabularies; several names do not map one to one (shadcn's `accent` is a hover background, ours the interactive colour); `destructive` would silently use the reserved red.
- Why rejected: one vocabulary and a lint that allows exactly our names are worth a codemod run.

### Our own Vite gallery with Playwright (T3-B), or Storybook tested by Playwright Test (T3-C)

- Pros: one browser-test runner for the repository.
- Cons: T3-B has no prop controls, docs pages or axe panel; T3-C does not run `play` functions as tests and needs a crawler over the story index.
- Why rejected: `addon-vitest` keeps interaction and axe tests with the stories, per theme, without a harness of our own.

### Import `docs/design-system/tokens.css` directly (R2-B)

- Why rejected: the package would reach outside its folder, and the console image would need a `.dockerignore` exception.

### A neutral error Notice (R3-B)

- Why rejected: an API error that belongs to no field would look less urgent than a field error.

## Consequences

**Positive**

- One colour vocabulary in code, CLAUDE.md, the guidelines and the contrast check; lint rejects any class the theme does not define, any raw colour, and any reserved colour outside `tones.ts`.
- Keyboard and ARIA behaviour comes from Base UI; every story checks keyboard use and axe in both themes in CI.
- Contrast is checked from the tokens, so a token change that breaks a pair fails the build before any screen uses it. During F-01 it caught a real failure: a red menu item on the red hover tint over the dark overlay.

**Negative / costs we accept**

- The codemod and its complete mapping table, patch files for hand fixes, a scratch CSS file the CLI writes into, `tw-animate-css`, strict catalog mode, the Tailwind lint plugin, per-role colour namespaces and token-step spacing rules.
- shadcn's registry content is not pinned; each `shadcn add` is reviewed as third-party code.
- Two browser-test runners (Vitest browser mode for stories, Playwright Test for the console).
- Tailwind replaces the `hf-` CSS class convention: `docs/design-system/components.css` becomes reference styling for the key-screen HTML only.
- Bundle: every component rendered once is 167 KiB gzip of JavaScript (React included) and 35 KiB gzip of CSS; F-02 sets the budget.

**Follow-up work**

- F-02 adds the console's Playwright Test suite to `pnpm test:e2e`, sets the bundle budget, and runs the offline-asset check on the console build.
- Later items add components under `docs/design-system/CONTRIBUTING.md`.

## Revisit when

- Base UI or shadcn changes direction (a breaking Base UI release, or the registry dropping the Base UI variant).
- Patch files keep growing per `shadcn add`, so the codemod costs more than writing components by hand.
- Tailwind's lint plugin or Storybook's Vitest addon stops keeping up with Tailwind, Vite or React releases.

## References

- Design: [`docs/designs/F-01-design-system.md`](../designs/F-01-design-system.md)
- Architecture Design Document, decision log (D-07, D-38); CLAUDE.md §20
- [`docs/design-system/CONTRIBUTING.md`](../design-system/CONTRIBUTING.md)
