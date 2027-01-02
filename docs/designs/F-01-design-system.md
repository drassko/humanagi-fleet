# F-01 Design system package

*   **Author:** Dragan Stankovski
*   **Status:** Approved
*   **Date:** 2026-12-13
*   **Amended by F-10 (2026-12-18):** StopButton is built by F-10, not F-18, because F-10's command bar needs it; F-10 also adds ProgressBar ([F-10](F-10-fleet-dashboard.md), Technical Plan §10).
*   **Backlog item:** F-01 (milestone M0; EGM Full mode: designed through the full Elephant-Goldfish workflow of brainstorm, draft and multi-stage review, CLAUDE.md §5.1)
*   **Implements:** CLAUDE.md §20 (UI design system); `docs/design-system/` (tokens, component styles, guidelines); decision D-07 ([ADR-0007](../adr/0007-console-react-vite.md)); rules 21–23.
*   **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (M0/M1 brainstorm). Decisions are cited at their source documents (see Inherited decisions), not at the RFC.
*   **References:** Rule numbers refer to CLAUDE.md §2. The design-system source of truth is, in order: `docs/design-system/tokens.css` → `docs/design-system/components/*.md` → `docs/design-system/README.md` → `docs/screens/source/*.html` → `docs/screens/*.png` (CLAUDE.md, "Source of truth"). Like the Architecture Design Document, the design system has a claude.ai original, linked in [CLAUDE.md](../../CLAUDE.md) (the paragraph "The originals live in claude.ai"); `docs/` holds exported copies, and every guideline edit is made in both.

--------------------------------------------------------------------------------

## Overview

F-01 turns the design system, which today exists only as documents, into a package the console can use. It delivers:

- `packages/design-system`, which exports the design tokens (a generated copy of `docs/design-system/tokens.css`, checked against its source), the self-hosted Roboto and Roboto Mono fonts, and the React components the M0 and M1 screens need: the console shell and its "no access" page (F-02), sites, users and invitations (F-31) and tenant creation (F-39). For the Keycloak sign-in and MFA pages (F-04), which are Keycloak templates and not React, it exports the tokens and fonts as plain CSS;
- a component gallery that renders every component in both themes, plus composition stories that stand in for the M1 screens, which have no reference designs;
- automated checks: contrast for every registered text and control colour pair in both themes, accessibility (axe) on the gallery in both themes, and lint rules that reject raw colours, classes the theme does not define, off-grid spacing and reserved colours outside one file;
- a contribution contract that every later component follows, so the robot, alarm and map components built in later items meet the same requirements without re-deciding them.

F-01 builds no screen and no navigation. The console shell and its routing are F-02.

## Inherited decisions

| Decision | Source | How F-01 uses it |
| --- | --- | --- |
| React and TypeScript, built with Vite, served by Nginx as static files; TanStack Router | [ADR-0007](../adr/0007-console-react-vite.md) (D-07) | Components are React; the gallery is built with Vite; SideNav takes the router's link component |
| Tokens only; status and severity colours reserved, always with icon and word; themes never mixed, dark default | CLAUDE.md §2 rules 21–23, §20.3–§20.4 | The token export, the reserved-colour list, the lint rules, the contrast check |
| F-01 delivers only the components the M0 and M1 screens use; robot, alarm and map components are built by the items that first use them | [`docs/backlog.md`](../backlog.md) F-01 (RFC decision 4) | Component list; RobotCard, KpiTile, Telemetry → F-10; MapMarkers → F-14; StopButton → F-18; AlarmRow, ThresholdBar → F-22; PoiProgress, CaptureCard → F-12/F-23 |
| StatusChip and SeverityBadge stay in F-01; they are the components that display a status or severity | [`docs/backlog.md`](../backlog.md) F-01 (RFC decision 14) | Both are built and shown in the gallery although no M1 screen shows a robot or an alarm. The RFC called them "the only sanctioned use" of the reserved colours; the guidelines sanction four more uses (see Reserved colours), and this design lists all six in one place |
| Account states (invited, active, suspended, expired) use a neutral Tag, never a status or severity colour | [`docs/backlog.md`](../backlog.md) F-01 | The Tag component |
| Fonts self-hosted; nothing loads from the internet (air-gapped installs) | CLAUDE.md §20.2; [`docs/design-system/README.md`](../design-system/README.md) | The font files ship inside the package |
| Lucide icons, 16 px inline and 20 px navigation, stroke 1.75, `currentColor`; status icons reserved | CLAUDE.md §20.5; [`docs/design-system/README.md`](../design-system/README.md) | The icon dependency and its wrapper |
| Per-user settings (theme, collapsed navigation) are stored by the console: browser storage in F-02, a per-person table on the server in F-04 | [`docs/backlog.md`](../backlog.md) F-04; CLAUDE.md §15 and Table 19 (RFC decision 15) | Components take the theme from `data-theme` on `<html>` and hold no settings themselves |

## The Problem

The design system exists as tokens, reference CSS and guidelines, but has no code the console can import, no guidelines or reference screens for the M1 components, and no automated enforcement.

- **Nothing to build screens with.** `packages/design-system` exports one placeholder constant, and `apps/console` renders a heading. `docs/design-system/components.css` holds token-only reference styles for buttons, fields, tables, tabs and navigation, but there are no React components, no keyboard behaviour and no tests. F-02, F-31 and F-39 each need the same buttons, fields, tables and dialogs. Without a shared set, each screen builds its own, and the rules that make the console usable in a control room drift apart screen by screen.
- **The guidelines cover the wrong components for M1.** Of the 16 component guidelines in `docs/design-system/components/`, nine describe robot, alarm and map components that later items build. The M1 screens need 14 components that have no guideline: Icon, TextInput, Select, Combobox, Checkbox, Menu, TopBar, Dialog, ConfirmDialog, Tooltip, Notice, EmptyState, SecretField and Tag.
- **No reference screens for M1.** The seven key screens show robots, maps and reports. None shows sites, users, invitations or tenant creation, so nothing visual checks that the M1 components compose into usable screens.
- **The rules are not enforced.** Rule 21 (tokens only), rule 22 (reserved status and severity colours) and §20.9 (4.5:1 text contrast, 3:1 for controls and focus, in both themes) are checked by reading. ESLint does not read CSS, so a raw hex value in a stylesheet passes today. No automated contrast or accessibility check exists, and Playwright is not yet installed.
- **Fonts would load from the internet.** Air-gapped installs cannot reach Google Fonts, so a console that links to them renders in a fallback font there and sends requests to Google on connected installs.
- **The M1 screens depend on the most demanding interactive patterns.** Selects, multi-selects, tooltips, menus and dialogs must be fully keyboard-operable, trap and return focus, and announce themselves to screen readers, following the WAI-ARIA Authoring Practices patterns for listbox, combobox, menu button, tooltip and modal dialog. Every M1 screen uses them.

## Goals

1.  **One token source.** `packages/design-system` exports `tokens.css`, a generated copy of `docs/design-system/tokens.css` (a one-line header followed by the unchanged bytes of the source), never edited by hand: dark is the default, light applies through `data-theme="light"` on `<html>`. `pnpm check:docs` fails when the copy differs from its source.
2.  **Fonts that work offline.** Roboto (400, 500, 600, 700) and Roboto Mono (400, 500) ship inside the package from a pinned source, and the package and its Storybook build load no font, stylesheet or icon from outside the build. The same check on the console's own build, and CUJ 5, belong to F-02, which builds the console.
3.  **The M0/M1 components, and only those.** The package exports the React components that the shell, the no-access page, sites, users, invitations and tenant creation need, including StatusChip and SeverityBadge and a neutral Tag for account states. Each component:
    - uses tokens only and works in both themes;
    - is fully keyboard-operable, with visible focus and ARIA roles and states from the matching WAI-ARIA Authoring Practices pattern;
    - has a guideline in `docs/design-system/components/` (and in the claude.ai original);
    - has story tests for its behaviour: keyboard and pointer `play` functions, and axe, in both themes.

    The exact list and props are fixed in the Technical Plan and exercised by the composition stories (goal 4).
4.  **Proof that the components compose.** A gallery renders every component in every variant and state, in both themes, plus composition stories of the M1 screens: the invite flow, the user table with role and scope, the suspend confirmation, the shell, and the site form. They are reviewed by the human approver in both themes (see Composition stories).
5.  **Automated enforcement.**
    - Contrast: every colour pair registered in `test/contrast-pairs.ts` passes in both themes (text ≥ 4.5:1; icons, control borders and focus rings ≥ 3:1), checked from the tokens in CI. F-01 registers every pair its components use, and a guard fails when a component uses a colour that no registered pair covers.
    - Accessibility: the gallery passes axe in both themes, in Chromium (Vitest browser mode with Playwright), in CI.
    - No raw colours (hex, `rgb()`, `hsl()`, `oklch()`, `color-mix()`) in TypeScript or CSS outside the token files; no Tailwind class the theme does not define; no arbitrary values; spacing only on the token steps. All enforced by lint in CI.
    - The reserved status and severity colours appear only in `src/reserved/tones.ts`, whose entries are the reserved list (see Reserved colours), enforced by lint.
6.  **A contribution contract.** A written checklist every later component follows (gallery entry in both themes, contrast-pair registration, lint, story tests, prop naming, guideline file, how to add a shadcn part), so F-10, F-12, F-14, F-18, F-22 and F-23 add their components without re-deciding the rules.

## Non-Goals

*   The console shell, routing, navigation by capability, theme switching and settings storage (F-02, F-04). F-01 provides SideNav and TopBar as components; F-02 wires them.
*   Robot, alarm and map components (RobotCard, KpiTile, Telemetry, MapMarkers, StopButton, AlarmRow, ThresholdBar, PoiProgress, CaptureCard); their items build them under the contract (goal 6). Their existing guidelines stay as they are.
*   Theming the Keycloak sign-in and MFA pages (F-04). F-01 exports the plain `tokens.css` and `fonts.css` those pages use.
*   Toasts (no M1 flow needs a transient message; Notice covers errors), date and time pickers (M1 has no date input), charts, the 3D point-cloud view and map rendering. Their theme entries (`--chart-*`, `--map-*`) are added by the items that need them.
*   A logo or brand mark (input 10 in `docs/inputs/README.md`, the product name and logo, is pending; the working name is set in Roboto SemiBold).
*   Translations and right-to-left layouts; the console is English in phase 1.
*   Publishing the package outside the monorepo.
*   Pixel-level visual regression testing.

## Open Questions

*   None open. Decisions T1–T3 and R1–R4 in the Technical Plan settle the component foundation, the colour vocabulary, the gallery, the token copy, the reserved-colour list and the test runner; the plan states the remaining choices (fonts, icons, contrast tool, lint tools, file layout) with their reasons and the alternatives weighed.

## Critical User Journeys (CUJs)

### CUJ 1: A developer builds an M1 screen

*   **Given**: F-01 is merged, and F-31 needs the user table and the invite dialog.
*   **When**: the developer imports DataTable, Tag, Dialog, Field, Select and Combobox from `@humanagi/design-system` and composes the screen as the composition stories show.
*   **Then**: the screen renders in both themes with no colour, font or spacing value written in the screen's code; keyboard users can reach and operate every control; the developer wrote no focus, popup or ARIA handling.

### CUJ 2: A raw or reserved colour slips in

*   **Given**: the lint rules run in CI.
*   **When**: a change adds `#FF5C57` to a CSS file; a Tailwind class such as `bg-[#FF5C57]` or `bg-(--status-error)`; a class that no theme entry defines (for example shadcn's `bg-destructive` after a `shadcn add` without the codemod, or `bg-hf-primary`, a text colour used as a background); `p-5` (20 px, off the token grid); or a reserved class such as `text-hf-status-error` anywhere outside `src/reserved/tones.ts`.
*   **Then**: `pnpm lint` fails and names the file, the class or value, and the rule.

### CUJ 3: A token change breaks contrast

*   **Given**: the contrast check registers every colour pair the components use, and the guard confirms no colour is used without a registered pair.
*   **When**: someone changes `--text-muted` in light theme to a lighter grey.
*   **Then**: the contrast test fails, naming the pair (`hf-muted` on `hf-surface`, light), its ratio and the required minimum.

### CUJ 4: A later item adds a component

*   **Given**: F-22 needs AlarmRow.
*   **When**: the developer runs `shadcn:prepare`, `shadcn add` for any generic part it needs and the codemod, writes the component, a story with both themes, its contrast pairs, its `tones.ts` entry (the AlarmRow guideline sanctions a severity edge) and its guideline, as the contribution contract lists.
*   **Then**: CI runs its stories with axe in both themes, checks its contrast pairs and lints it, with no change to F-01's tooling.

### CUJ 5: The console runs on an air-gapped install (verified in F-02)

*   **Given**: an install with no route to the internet.
*   **When**: an operator opens the console.
*   **Then**: Roboto and Roboto Mono render from the console's own assets, every icon renders, and the console build references no font, stylesheet or icon outside the install. F-01 supplies the bundled fonts and icons and proves the package and Storybook build meet this; F-02 adds the check on the console build to its acceptance criteria.

## Technical Plan (Architecture)

### Decisions

| ID | Question | Decision |
| --- | --- | --- |
| T1 | What the interactive components are built on | **shadcn/ui** (CLI 4.24) with its **Base UI** variant, styled with **Tailwind CSS v4**. The CLI copies component source into the repository; we own and restyle it with a codemod. Base UI (`@base-ui/react` 1.9) supplies keyboard, focus and ARIA behaviour, including Combobox with single and multiple selection. This replaces the `hf-` CSS class convention of CLAUDE.md §4 and §20.6, so the F-01 PR changes both and the design-system README, and records the choice in ADR-0038. **Reaffirmed after review (R1)**, with the costs in the table below. |
| T2 | Which colour names component code uses | **Our token names only.** Tailwind's theme exposes only our tokens, under an `hf-` prefix, each in the namespace of its own role (backgrounds only as `bg-hf-*`, text only as `text-hf-*`, borders only as `border-hf-*`). Tailwind's default palette and shadcn's names (`primary`, `muted-foreground`, `destructive` …) do not exist. After every `shadcn add`, a checked-in codemod rewrites shadcn's classes to ours; a lint rule fails on any class the theme does not define. |
| T3 | What the gallery is built with | **Storybook 11** (`@storybook/react-vite`) with a theme switch and `@storybook/addon-a11y`. The deciding reason is `@storybook/addon-vitest`: it runs every story's `play` function and axe as a test in Chromium, in both themes, in CI, without a harness of our own. |
| R1 | T1 again, after the review found its costs | **Keep T1.** The reasons recorded in ADR-0038 are Tailwind's way of working for later items and the generic shadcn parts later items may want (date picker, toast, sheet, popover); the domain components later items add (AlarmRow, RobotCard, MapMarkers …) are not in the shadcn registry and are written by hand under the contract. The costs accepted: the codemod and its complete mapping table, patch files for hand fixes, a scratch CSS file, `tw-animate-css`, strict catalog mode, the Tailwind lint plugin, per-role colour namespaces, token-step spacing rules, and the convention change in CLAUDE.md and the README. |
| R2 | How the tokens reach the package | **A generated copy**, checked by `tools/check_doc_drift.py` (`pnpm check:docs`) like the other token copies. The M0/M1 RFC said "imported, not copied"; a direct import with a one-line `.dockerignore` exception was weighed (see Alternatives) and the author kept the copy so the package never reads outside its own folder. It still meets the backlog's "not a hand-made copy". |
| R3 | May the error Notice use `status-error` | **Yes, the Field treatment** (`status-error` text and the `circle-alert` icon). Notice joins the reserved list; its guideline and ADR-0038 cite Field as the precedent. |
| R4 | Which runner runs the story tests | **Vitest browser mode through `addon-vitest`**, with Playwright as its browser provider. Console end-to-end tests (F-02 on) use Playwright Test; `pnpm test:e2e` runs both. ADR-0038 records the two runners and why. |

Other choices, with their reasons (alternatives in Alternatives Considered):

| Topic | Choice | Why |
| --- | --- | --- |
| Fonts | `@fontsource/roboto` and `@fontsource/roboto-mono` 5.3.1 (OFL-1.1), pinned in the pnpm catalog; only the weights §20.2 lists are imported | Pinned and integrity-checked through the lockfile like every other dependency (ADR-0025); Vite bundles the `woff2` files into the build's own assets |
| Icons | `lucide-react` 1.91.0, pinned in the catalog (shadcn's default icon library) | §20.5 names Lucide; one `Icon` wrapper fixes size (16 or 20 px) and stroke 1.75 |
| Contrast check | A Vitest unit test that parses the generated token file with `postcss`, resolves `var()` references per theme, composites tints over their background, and computes the WCAG ratio with `culori` 4.0.2 | Reads the tokens directly, without a browser, and names the exact failing pair; axe in the browser covers what is rendered, but only for text contrast |
| Lint | ESLint with `eslint-plugin-better-tailwindcss` 4.12 (`no-unknown-classes`, `no-restricted-classes`) and `no-restricted-syntax` rules for TypeScript; Stylelint 18 with `color-no-hex`, `color-named` and a reserved-token rule for CSS | ESLint does not read CSS; Tailwind v4 silently ignores unknown class names, so a lint rule has to catch them |
| Class merging | `clsx` and `tailwind-merge`, extended with our theme names | Without the extension, `tailwind-merge` cannot tell `text-hf-primary` (a colour) from `text-body` (a size) and drops one of them |
| Animations | `tw-animate-css`, pinned in the catalog and imported in `theme.css` | shadcn's overlays use its classes (`data-open:animate-in`, `fade-in-0`, `zoom-in-95`) for open and close transitions |

### Overall shape

```text
docs/design-system/tokens.css  (source of truth, hand-edited)
        │ pnpm --filter @humanagi/design-system sync:tokens  (header + unchanged bytes)
        │ pnpm check:docs fails if the copy differs
        ▼
packages/design-system/
  src/styles/tokens.css       generated copy             → export "./tokens.css" (plain CSS, F-04's Keycloak pages)
  src/styles/fonts.css        @fontsource imports        → export "./fonts.css"  (plain CSS)
  src/styles/theme.css        Tailwind entry: tailwindcss, tw-animate-css, tokens.css, fonts.css,
                              @theme with hf-* names per role → export "./theme.css" (needs @tailwindcss/vite)
  src/reserved/tones.ts       the only file with reserved status/severity classes
  src/components/ui/          shadcn source (Base UI), restyled by the codemod and patches
  src/components/             public components built on them
  src/lib/cn.ts               clsx + tailwind-merge extended with hf-* names
  src/index.ts                public exports
  .storybook/                 Storybook 11: theme switch, a11y, vitest addons
  src/**/*.stories.tsx        every component, every variant and state; composition stories
  test/                       contrast check, colour-coverage guard, cn
  scripts/                    sync-tokens, shadcn-prepare, shadcn-codemod (+ patches), offline check, bundle probe
  components.json             shadcn configuration (Base UI; CSS file = an ignored scratch file)
        │
        ▼
apps/console  imports @humanagi/design-system and its theme.css (wired in F-02)
```

### Tokens in Tailwind (T2)

- `src/styles/tokens.css` is a generated copy of `docs/design-system/tokens.css`: a one-line header followed by the unchanged bytes of the source. A copy, rather than an import across folders, so the package never reads outside its own folder (R2). `tools/check_doc_drift.py` (`pnpm check:docs`) fails when the copy differs, as it already does for `tokens.json` and the CLAUDE.md token block; `sync:tokens` rewrites it.
- `theme.css` imports `tokens.css` unlayered, before Tailwind's own layers, so the token custom properties always resolve, and registers each token in the namespace of its role. The table is authoritative; each name is `hf-` plus a short role name:

  | Token | Tailwind namespace and name | Classes |
  | --- | --- | --- |
  | `--bg-canvas`, `--bg-surface`, `--bg-raised`, `--bg-overlay` | `--background-color-hf-canvas`, `-hf-surface`, `-hf-raised`, `-hf-overlay` | `bg-hf-surface` |
  | `--accent`, `--accent-soft` | `--background-color-hf-accent`, `-hf-accent-soft` | `bg-hf-accent` |
  | `--border-subtle` | `--background-color-hf-subtle` (separators), `--border-color-hf-subtle` | `bg-hf-subtle`, `border-hf-subtle` |
  | `--text-primary`, `--text-secondary`, `--text-muted` | `--text-color-hf-primary`, `-hf-secondary`, `-hf-muted` | `text-hf-secondary` |
  | `--accent` (links), `--on-accent` | `--text-color-hf-accent`, `-hf-on-accent` | `text-hf-on-accent` |
  | `--border-control`, `--accent` | `--border-color-hf-control`, `-hf-accent` | `border-hf-control` |
  | `--focus-ring` | `--ring-color-hf-focus`, `--outline-color-hf-focus`, `--border-color-hf-focus` | `ring-hf-focus` |
  | `--bg-canvas`, `--border-subtle` (ring offsets and outlines) | `--ring-color-hf-canvas`, `--ring-color-hf-subtle` | `ring-hf-subtle` |
  | `--status-*`, `--sev-*` | `--background-color-hf-status-*`, `--text-color-hf-status-*`, `--border-color-hf-status-*` and the same for `hf-sev-*` | reserved: only in `src/reserved/tones.ts` |
  | Status tints (§20.4) and the danger hover tint | `--background-color-hf-status-<state>-tint: color-mix(in srgb, var(--status-<state>) 14%, transparent)` for each tinted state; `--background-color-hf-status-error-hover: color-mix(in srgb, var(--status-error) 12%, transparent)` | reserved: `bg-hf-status-paused-tint` only in `tones.ts` |
  | `--radius-sm` … `--radius-xl` | Tailwind radius `sm` … `xl` (values set from the tokens) | `rounded-md` |
  | `--shadow-overlay` | `--shadow-hf-overlay`, the only shadow | `shadow-hf-overlay` |
  | `--control-sm/md/lg`, `--nav-width`, `--nav-width-collapsed`, `--topbar-height` | spacing entries `control-sm`, `control-md`, `control-lg`, `nav`, `nav-collapsed`, `topbar` | `h-control-md`, `w-nav` |
  | Type styles §20.2 (display … data) | font-size entries with line height, weight and tracking; `text-label` is an `@utility` that also sets uppercase and 0.06em tracking | `text-h2`, `text-data`, `text-label` |

- `--color-*` stays empty, so a token works only in its role: `bg-hf-primary` (a text colour as a background) and `text-hf-canvas` do not exist and fail `no-unknown-classes`. The `hf-` prefix means no name collides with a shadcn name, so a shadcn class the codemod missed is unknown, not silently wrong. Tailwind's default colours, shadows and font sizes are cleared.
- **Spacing.** Tailwind's numeric scale (4 px step) stays, because the same scale drives sizes and positions (`size-4` icons, `min-w-32` menus, `inset-x-3`), which are dimensions, not spacing. Spacing utilities (padding, margin, gap, `space-*`) are allowed only on the token steps: 0, 1, 2, 3, 4, 6, 8 and 12, which are 0, 4, 8, 12, 16, 24, 32 and 48 px, matching `--space-1` … `--space-7` (CONTRIBUTING lists the mapping: `p-4` = `space-4`, `p-6` = `space-5`). `no-restricted-classes` rejects every other spacing step. Control heights use `h-control-*`.
- No arbitrary values or arbitrary variables in the utility itself (the part after the last variant, such as `bg-[#fff]`, `p-[3px]` or `bg-(--status-error)`), and no opacity modifiers on colours (`/50`); lint rejects them. Arbitrary *variants* stay allowed (`data-[size=sm]:`, `has-[>[data-slot=field]]:`, `group-data-[variant=line]/tabs-list:`), because shadcn and Base UI select states through them. Base UI's positioning variables are the one allowed set of arbitrary variables, by name: `--anchor-width`, `--anchor-height`, `--available-width`, `--available-height`, `--transform-origin` (as in `w-(--anchor-width)`).
- Theme switching stays with CSS: components read the tokens, and the theme is `data-theme` on `<html>`, which F-02 sets. No component holds theme state, and no `dark:` variant exists.

### Components (the M0/M1 set)

Each component lives in `src/components/`, uses only `hf-*` classes, ships a guideline in `docs/design-system/components/`, and has stories for every variant and state in both themes. "Base" names the shadcn part (Base UI variant) it starts from; "ours" means written here. Props follow one convention: a controlled prop `x` pairs with `onXChange` (`value`/`onValueChange`, `checked`/`onCheckedChange`, `open`/`onOpenChange`, `collapsed`/`onCollapsedChange`). Only DataTable, Dialog, EmptyState and Notice accept a `className`, for layout only; no component accepts a colour.

| Component | Base | Used by | Behaviour |
| --- | --- | --- | --- |
| Button | shadcn `button` | every screen | Variants `primary`, `secondary`, `ghost`, `danger`; sizes `sm`, `md`, `lg`. With `disabledReason`, the button gets `aria-disabled="true"` (it stays focusable), ignores activation, and shows the reason in a Tooltip that is also its `aria-describedby` text (Button guideline; the one sanctioned case of a Tooltip holding essential information). `loading` shows a spinner, keeps the label and sets `aria-busy`. Icon-only: `icon` with a required `aria-label`, no visible label, square at the size's control height |
| Icon | ours, over `lucide-react` | everywhere | Size 16 or 20, stroke 1.75, `currentColor`; `aria-hidden` unless `label` is given |
| Field | shadcn `field`, `label` | forms | Label above ("Label · unit"); help in `text-hf-muted`; an error replaces the help with `status-error` text, the `circle-alert` icon and a `status-error` control border (`Field.md`). Field provides a React context (`FieldContext`: control `id`, `describedBy`, `invalid`) that TextInput, Select, Combobox and Checkbox read, so the child control gets its label association, `aria-invalid`, `aria-describedby` and the error border without extra props |
| TextInput | shadcn `input` | forms | `bg-hf-raised`, `border-hf-control`, `control-md` height; `copyable` makes it read-only with a Copy button (used for the invitation link) |
| Select | shadcn `select` | role picker | Full keyboard and typeahead |
| Combobox | shadcn `combobox` | timezone (≈ 400 IANA names), site scope | Filters as you type. With `multiple`, chosen items show as removable chips. With `multiple` and `allOption`, the value is `string[] \| "all"`: choosing the all option ("All sites, including future sites") sets `"all"` and clears the chips; choosing an item while `"all"` is set replaces it with `[item]` |
| Checkbox | shadcn `checkbox` | forms | `checked`, `indeterminate` |
| DataTable | shadcn `table` + ours | users, sites, tenants | Label-style header, 13 px body, hover `bg-hf-raised`; numbers and IDs end-aligned in data style; cursor pagination with Previous and Next only; loading shows 5 skeleton rows and sets `aria-busy`; error renders a Notice; empty renders an EmptyState; no sorting in F-01 (lists sort on the server; `DataTable.md` is amended) |
| Tabs | shadcn `tabs` | user detail | Renders the tab list only (panels belong to the screen); ≤ 5 tabs; active `text-hf-primary` with a 2 px `hf-accent` underline; optional count |
| SideNav | written in this package, on Base UI Tooltip | shell | 232 ↔ 64 px; burger button with `aria-label` "Collapse menu"/"Expand menu" and `aria-expanded`; collapsed: labels become tooltips, the alarm count becomes a badge on the icon, group headings become dividers; current item `bg-hf-accent-soft` with `hf-accent` icon; the Alarms count badge filled `sev-alarm` with its count in `on-accent` (`SideNav.md`, §20.5); links rendered through `renderLink` so F-02 passes TanStack Router's `Link`. Not the shadcn `sidebar` part, which stores its state in a cookie and binds Ctrl/Cmd+B |
| Menu | shadcn `dropdown-menu` | table row actions (F-31), TopBar | A trigger (an icon-only ghost Button with `aria-label`, or a custom trigger) opens a list of action items and radio groups; keyboard per the WAI-ARIA menu button pattern; `tone: "danger"` items use `dangerAction` |
| TopBar | written in this package, with Menu and shadcn `avatar` | shell | 56 px on `bg-hf-surface`; slots `start`, `center`, `end`; avatar menu with action items and a radio group (Theme: Dark, Light) |
| Dialog | shadcn `dialog` | invite, edit grant | Focus trapped and returned; `radius-xl`, `bg-hf-overlay`, `shadow-hf-overlay`; Esc closes unless `dismissible={false}` |
| ConfirmDialog | shadcn `alert-dialog` | suspend, remove, revoke | Title object first ("Suspend Ana Petrova?"), one consequence sentence, a confirm label naming the object; `onConfirm` may return a promise: the button shows `loading`, and a rejection shows an error Notice inside the dialog, which stays open |
| Tooltip | shadcn `tooltip` | disabled buttons, collapsed nav | Opens on hover and keyboard focus, closes on Esc |
| Notice | shadcn `alert` | API errors, form-level errors | `tone`: `info` (neutral) or `error` (the Field treatment: `status-error` text and the `circle-alert` icon, R3); optional request ID in data style with a Copy button |
| EmptyState | shadcn `empty` | empty tables | Icon, title, optional description and one action Button |
| SecretField | ours | the invitation's one-time code; later API keys (F-26) | Read-only, data style, Copy button announcing "Copied"; fixed help line "Shown once. Copy it now; it cannot be shown again."; the value lives only in component state (see Risks) |
| Tag | ours | account states | `invited`, `active`, `suspended`, `expired`; neutral only (`bg-hf-raised`, `border-hf-subtle`, `text-hf-primary`) with a non-reserved icon and the word (`mail`, `user-check`, `user-x`, `clock-alert`); "Suspended" is not red (rule 22) |
| StatusChip | ours (from `.hf-status`) | robots (F-10 on) | The nine states of §20.4: idle, charging, inspecting, guiding, navigating, paused, error, offline, maintenance; reserved colour at 14 % tint, `text-hf-primary` word, the reserved icon; Offline hollow (a 1 px outline, no fill) with the time since `lastSeen` |
| SeverityBadge | ours (from `.hf-sev`) | alarms (F-22 on) | `critical`, `alarm`, `warning`, `info`, `ok`; outline badge in label style; Critical filled (`hf-sev-critical` background, `hf-on-accent` text) |

**Props.** The public prop types, which F-02, F-31 and F-39 code against:

```ts
type ButtonProps = { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md" | "lg";
  disabledReason?: string; loading?: boolean; onClick?: () => void; type?: "button" | "submit" }
  & ({ children: ReactNode; icon?: LucideIcon } | { icon: LucideIcon; "aria-label": string; children?: never });
type IconProps = { icon: LucideIcon; size?: 16 | 20; label?: string };
type FieldProps = { label: string; unit?: string; help?: string; error?: string; required?: boolean; children: ReactElement };
type TextInputProps = { value: string; onValueChange?: (v: string) => void; placeholder?: string; copyable?: boolean; type?: "text" | "email" };
type Option = { value: string; label: string; description?: string };
type SelectProps = { options: Option[]; value: string | null; onValueChange: (v: string) => void; placeholder?: string };
type ComboboxProps =
  | { options: Option[]; multiple?: false; value: string | null; onValueChange: (v: string | null) => void; placeholder?: string; emptyText?: string }
  | { options: Option[]; multiple: true; allOption?: { label: string }; value: string[] | "all";
      onValueChange: (v: string[] | "all") => void; placeholder?: string; emptyText?: string };
type CheckboxProps = { checked: boolean; indeterminate?: boolean; onCheckedChange: (c: boolean) => void; "aria-label"?: string };
type Column<T> = { key: string; header: string; cell: (row: T) => ReactNode; align?: "start" | "end"; mono?: boolean; width?: string };
type DataTableProps<T> = { columns: Column<T>[]; rows: T[]; getRowId: (row: T) => string; loading?: boolean;
  error?: { title: string; detail?: string; requestId?: string }; empty: EmptyStateProps;
  pagination?: { hasPrevious: boolean; hasNext: boolean; onPrevious: () => void; onNext: () => void }; className?: string };
type TabsProps = { items: { id: string; label: string; count?: number }[]; value: string; onValueChange: (id: string) => void };
type NavItem = { id: string; label: string; icon: LucideIcon; href: string; badge?: number };
type SideNavProps = { items: NavItem[]; groups?: { id: string; label: string; itemIds: string[] }[]; currentId: string;
  collapsed: boolean; onCollapsedChange: (c: boolean) => void; header?: ReactNode;
  renderLink?: (p: { href: string; className: string; "aria-current"?: "page"; children: ReactNode }) => ReactNode };
type MenuItem = { type: "action"; id: string; label: string; onSelect: () => void; tone?: "default" | "danger" }
  | { type: "radio"; id: string; label: string; options: Option[]; value: string; onValueChange: (v: string) => void };
type MenuProps = { label: string; items: MenuItem[]; trigger?: ReactElement };   // label: the trigger's aria-label
type TopBarProps = { start?: ReactNode; center?: ReactNode; end?: ReactNode; user: { name: string; email: string }; menuItems: MenuItem[] };
type DialogProps = { open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: string;
  children: ReactNode; footer: ReactNode; dismissible?: boolean; className?: string };
type ConfirmDialogProps = { open: boolean; onOpenChange: (o: boolean) => void; title: string; consequence: string;
  confirmLabel: string; tone?: "default" | "danger"; onConfirm: () => void | Promise<void> };
type TooltipProps = { content: string; children: ReactElement };
type NoticeProps = { tone: "info" | "error"; title: string; children?: ReactNode; requestId?: string; className?: string };
type EmptyStateProps = { icon: LucideIcon; title: string; description?: string; action?: ButtonProps; className?: string };
type SecretFieldProps = { label: string; value: string; onCopy?: () => void };
type TagProps = { state: "invited" | "active" | "suspended" | "expired" };
type StatusChipProps = { status: "idle" | "charging" | "inspecting" | "guiding" | "navigating" | "paused" | "error" | "offline" | "maintenance"; lastSeen?: Date };
type SeverityBadgeProps = { severity: "critical" | "alarm" | "warning" | "info" | "ok" };
```

### Reserved colours

`src/reserved/tones.ts` is the only TypeScript file that may contain `hf-status-*` or `hf-sev-*` class strings. It exports closed, typed maps with full class literals (so Tailwind finds them), each entry with a comment citing the guideline line that sanctions it. Components import named treatments; they never write reserved classes. The reserved list:

| Treatment | Used by | Sanctioned by |
| --- | --- | --- |
| `statusTone[status]` (14 % tint, icon colour, Offline outline) | StatusChip | CLAUDE.md §20.4; `StatusChip.md` |
| `severityTone[severity]` | SeverityBadge | CLAUDE.md §20.4; `SeverityBadge.md` |
| `dangerAction` (`status-error` outline, 12 % hover tint) | Button `danger` | CLAUDE.md §20.6; `Button.md` |
| `fieldError` (text, border, icon) | Field | CLAUDE.md §20.6; `Field.md` |
| `alarmBadge` (`sev-alarm` fill, `on-accent` count) | SideNav | CLAUDE.md §20.5; `SideNav.md` |
| `noticeError` (text, icon) | Notice | `Notice.md` (new), citing Field as the precedent; author decision R3 |
| `dangerMenuItem` (`status-error` text on the menu's highlight) | Menu `danger` items | `Menu.md` (new); added in phase 4, see "Found during phase 4" |

Lint enforces it (file 3) in every `.ts` and `.tsx` file of the package and the console: reserved classes anywhere else, in class strings, `cn` and `cva` calls or variables named for classes, fail; any string containing `-hf-status-`, `-hf-sev-`, `--status-` or `--sev-` in TypeScript outside `tones.ts` fails. Inside `tones.ts` only the reserved patterns are allowed; its hex, colour-function, arbitrary-value and spacing checks still apply. A later item adds an entry to `tones.ts` with its guideline line; the review question for that PR is whether the entry belongs. The codemod removes every reserved class from shadcn's `ui/*` parts; the wrappers apply the treatments.

### Composition stories (the M1 screens without reference designs)

Five stories, built only from the components above, with synthetic data (CLAUDE.md §5.2):

1. **Invite flow.** A Dialog with Field + TextInput (email, name), Select (role), Combobox `multiple` with "All sites, including future sites" (site scope); submit shows the invitation link in a `copyable` TextInput and the one-time code in a SecretField (the link is not a secret; ADR-0033), plus an error Notice with a request ID.
2. **User table.** DataTable with name, email (data style), Tag state, role and scope ("Site manager · Plant A, Plant B" or "Tenant admin · all sites"), a row action menu; plus its empty, loading and error states and cursor pagination.
3. **Suspend confirmation.** ConfirmDialog with `tone="danger"`: "Suspend Ana Petrova?", consequence "Ana loses access to this tenant on her next request. Her other tenants are not affected."
4. **Shell.** SideNav (expanded and collapsed, with the alarm badge) and TopBar with the avatar menu.
5. **Site form.** Field + TextInput (name), Combobox single (timezone, filtering ≈ 400 names), TextInput (address).

The human approver (CLAUDE.md §5.1) reviews the five stories in both themes before F-01 is done; the review is recorded in the PR.

### Gallery and tests (T3, R4)

- Storybook 11 runs from `packages/design-system` (`pnpm --filter @humanagi/design-system storybook`). A toolbar switch sets `data-theme` on the preview's `<html>`; a decorator renders each story on `bg-hf-canvas`.
- `@storybook/addon-vitest` turns every story into a test that runs in Chromium through Playwright: the story renders, its `play` function passes, and axe reports no violations. Two Vitest projects run every story once per theme. Every overlay component (Dialog, ConfirmDialog, Select, Combobox, Tooltip, Menu, the avatar menu) has an `Open` story whose `play` leaves it open, so axe checks the overlay's markup. The command is `pnpm --filter @humanagi/design-system test:stories`; the repository's `pnpm test:e2e` (CLAUDE.md §4) starts with it, and F-02 adds the console's Playwright Test suite to it.
- Plain unit tests (`pnpm test`, Vitest in Node): the contrast check; the colour-coverage guard; `cn` merging; the codemod's `transform`.
- **Contrast pairs.** `test/contrast-pairs.ts` is a literal table, grouped by component, of `{ name, foreground, background, minimum: 4.5 | 3 }`, in theme names (`hf-muted` on `hf-surface`). Phase 1 registers the token and control pairs; each component adds its pairs with the component (the full list is in file 24). Status and severity colours are registered over `hf-surface` and `hf-raised`, the backgrounds an F-01 DataTable row can have. F-01's DataTable has no row selection, so `hf-accent-soft` behind a chip or badge does not occur yet; the item that adds row selection registers those pairs and resolves them then (today light `sev-warning` measures 4.46:1 and `sev-info` 4.45:1 on `accent-soft`, below 4.5). A registered pair that fails with the current tokens stops the build and goes to the design-system owner; there are no exemptions for failing pairs. Disabled controls are exempt by WCAG 1.4.3 and are not registered.
- **Colour-coverage guard.** A unit test scans `src/**/*.{ts,tsx}` for `hf-*` colour classes and fails when a colour is used with no registered pair that includes it, naming the file and the class. This keeps the registry complete as components change. One fixed exemption: `hf-subtle`, which CLAUDE.md §20.3 defines as decorative only (dividers and card outlines carry no information), so it has no minimum; adding another exemption needs the same §20.3 basis.
- **Offline assets.** A script scans the Storybook preview's built assets (not the manager's own bundle) for fonts, stylesheets or icons loaded from `http:` or `https:` origins, and checks that Roboto and Roboto Mono `woff2` files are present. The same check on the console's build is added to F-02's acceptance criteria.
- CI: the `node` job installs Playwright's Chromium and runs `test:stories` after `pnpm test`, then builds Storybook and runs the offline check.

### The codemod (T2, R1)

`packages/design-system/scripts/shadcn-codemod.ts` exports `transform(source: string, file: string): { output: string; reports: Report[] }`; a thin CLI (`pnpm --filter @humanagi/design-system shadcn:codemod <files…>`, run with `tsx`) applies it to files and prints each report as `file:line class reason`. It:

- maps every shadcn colour class in the base-nova sources of the parts F-01 adds (19 parts with their registry dependencies), keeping every variant, arbitrary variants included (`hover:`, `focus-visible:`, `data-[size=sm]:`, `has-[>[data-slot=field]]:`):

  | shadcn | ours | shadcn | ours |
  | --- | --- | --- | --- |
  | `bg-background` | `bg-hf-canvas` | `text-foreground` | `text-hf-primary` |
  | `bg-card` | `bg-hf-surface` | `text-card-foreground` | `text-hf-primary` |
  | `bg-popover` | `bg-hf-overlay` | `text-popover-foreground` | `text-hf-primary` |
  | `bg-muted` | `bg-hf-raised` | `text-accent-foreground` | `text-hf-primary` |
  | `bg-secondary` | `bg-hf-raised` | `text-secondary-foreground` | `text-hf-primary` |
  | `bg-accent` (hover background) | `bg-hf-raised` | `text-muted-foreground` | `text-hf-muted` |
  | `bg-primary` | `bg-hf-accent` | `text-primary-foreground` | `text-hf-on-accent` |
  | `bg-input` | `bg-hf-raised` | `text-primary` (links) | `text-hf-accent` |
  | `bg-border` (separators) | `bg-hf-subtle` | `text-background`, `bg-foreground` (inverted tooltips) | `text-hf-primary`, `bg-hf-overlay`; reported |
  | `bg-black` (dialog backdrop) | `bg-hf-canvas opacity-70`; reported | `fill-foreground` | `fill-current` |
  | `border-border` | `border-hf-subtle` | `ring-ring`, `outline-ring` | `ring-hf-focus`, `outline-hf-focus` |
  | `border-input` | `border-hf-control` | `border-ring` | `border-hf-focus` |
  | `border-primary` | `border-hf-accent` | `ring-background` | `ring-hf-canvas` |
  | `ring-foreground` | `ring-hf-subtle` | `bg-transparent`, `border-transparent`, `text-current` | unchanged |

- removes every reserved class from `ui/*` and reports it: `bg-destructive`, `text-destructive`, `border-destructive`, `ring-destructive` and their variants, including `aria-invalid:*`; the wrappers apply `tones.ts` treatments instead;
- deletes every `dark:`-prefixed class (46 in these parts) and reports the count;
- removes opacity modifiers from colours (`bg-input/30` → `bg-hf-raised`) and reports each;
- maps font sizes, which our theme clears: `text-xs` → `text-small` (13 px), `text-sm` → `text-body` (14 px), `text-base` → `text-body`, each reported;
- maps shadows: `shadow-md` and `shadow-lg` on overlays → `shadow-hf-overlay`; `shadow-sm`, `shadow-xs` and any shadow on a non-overlay → removed (§20.3: cards never cast shadows); each reported;
- maps spacing classes off the token steps to the nearest step (ties round up: `gap-1.5` → `gap-2`, `px-2.5` → `px-3`, `py-0.5` → `py-1`, `p-5` → `p-6`) and reports each; a step more than 8 px from the nearest token step (`pr-18`) is reported, not rewritten, for a person to fix; control heights `h-7`, `h-8` → `h-control-sm`, `h-9` → `h-control-md`, `h-10`, `h-11` → `h-control-lg`, reported;
- maps arbitrary ring and outline widths to the theme's (`ring-[3px]` → `ring-2`, the 2 px focus ring of §20.9) and reports them; reports, without rewriting, any other arbitrary value in a utility, except Base UI's positioning variables (`--anchor-width`, `--anchor-height`, `--available-width`, `--available-height`, `--transform-origin`), which stay;
- maps shadcn's clamped radii (`rounded-[min(var(--radius-md),10px)]` → `rounded-md`) and its `text-[0.8rem]` (→ `text-small`), both added during the build because they recur across parts;
- added in phase 4, because they recur across the new parts: pixel radii on a token value (`rounded-[4px]` → `rounded-sm`); radii derived from `--radius` (`rounded-[calc(var(--radius)-5px)]` → `rounded-sm`); arbitrary spacing in px or rem to the nearest step within 8 px (`p-[3px]` → `p-1`, `ml-[-0.3rem]` → `-ml-1`); a line-height modifier on a font size (`text-sm/relaxed` → `text-body`, our type styles carry their line height); `ring-3` → `ring-2`, plus the 2 px `bg-canvas` offset on focus rings (the focus ring of §20.9); and a leading `"use client"` directive is removed (the CLI adds it on some runs and not others; the console has no React Server Components);
- reports arbitrary values only in token-bearing utilities, matching the lint rule (file 3);
- rewrites shadcn's `@/` import alias (`@/lib/cn`, `@/components/ui/…`) and the npm `cn` import to relative paths into the package;
- leaves radius classes (`rounded-sm` … `rounded-xl`, `rounded-full`, `rounded-none`) and animation classes (`tw-animate-css`) unchanged.

After the codemod, `scripts/shadcn-patches/<part>.patch` files hold any remaining hand fixes, applied with `git apply` (a patch already applied is skipped), so `shadcn:prepare && shadcn:add && shadcn:codemod && format && shadcn:patch` reproduces `ui/` exactly (checked in phase 4 by two clean rebuilds of all 19 parts that matched byte for byte). A rule that applies to more than one part goes into the codemod instead of a patch.

**Found during phase 4.** Patches `0003`–`0007` hold the one-off fixes: the alert's action padding (`pr-18` → `pr-12`), shadcn's `no-scrollbar` utility (not in our theme), the tabs underline in `hf-accent` (shadcn's inverted `bg-foreground`), the checkbox's dash for `indeterminate`, and a `removeLabel` on combobox chips (their remove buttons had no accessible name). Deviations from the component table, each forced by a failing check:

- **Menu `danger` items** use a new `tones.ts` entry, `dangerMenuItem` (`status-error` text on the menu's own `bg-raised` highlight), not `dangerAction`: `status-error` text on its 12 % tint over `bg-overlay` measures below 4.5:1 in the dark theme, and the contrast check failed it. `Menu.md` records it.
- **Combobox** has no chevron button: the generated one was a second tab stop without a name, which axe failed. The input opens the list on typing, Down or click.
- **TopBar**'s avatar button name starts with the visible initials ("AP, account menu for Ana Petrova"): axe's label-in-name rule (WCAG 2.5.3) counts them as visible text even when hidden from assistive technology.
- **Story harness**: `vitest.config.ts` pre-bundles the browser dependencies (`optimizeDeps.include`). Without it Vite found them mid-run, reloaded, and the reloaded stories saw a second React. The StatusChip Offline story sets `lastSeen` to four minutes before render, not a fixed clock; the assertion is the same.
- **Internal helpers**: `CopyButton` (TextInput, SecretField, Notice), `lib/use-copy.ts` and `lib/relative-time.ts`; none is exported. `src/stories/fixtures/synthetic/people.ts` (file 29) was created in phase 4, because the component stories use it.
- **Focus ring offset** (§20.9: a 2 px ring with a 2 px offset): the gap is drawn in `bg-canvas`, the page background, in both themes, through a new theme entry `--ring-offset-color-hf-canvas: var(--bg-canvas)` in `theme.css`; no new token or hex value. The ring against canvas is an existing registered pair (`hf-focus` on `hf-canvas`, 3:1). On a raised surface the gap reads as a thin page-coloured band between control and ring. The codemod adds `ring-offset-2 ring-offset-hf-canvas` wherever it narrows a shadcn focus ring (`focus-visible:` variants only; `aria-invalid:` rings get no offset), SideNav and TopBar add the same classes, and the colour-coverage guard now scans `ring-offset-hf-*` classes too. The author asked for this to be fixed during the build and left the colour choice open.

**Found during phase 5.** The multiple Combobox's open list had no accessible name (axe failed it in the invite flow); the list is now labelled by its Field, like the input, and a `MultipleOpen` story covers it. The offline check's two CSS patterns reported one `@import url(https:…)` line twice; they are one alternation now. The fixture holds 12 synthetic people across 2 sites, as specified. The invite flow's keyboard walk waits for each step to settle (Select typeahead, focus returning to the trigger) before the next key; the suite then passed four runs in a row.

**Found during phase 6.** The claude.ai original of the design-system README still described IBM Plex fonts loaded from Google Fonts: it had drifted from `docs/design-system/README.md` before F-01. Phase 6 published the current README over it, with CONTRIBUTING as a new section.

**Build notes.**

- Bundle probe (every export rendered once, React and React DOM included, production build): JavaScript 540.6 KiB, 167.2 KiB gzip; CSS 118.2 KiB, 34.8 KiB gzip (most of it the Roboto and Roboto Mono `@font-face` rules for every Unicode subset). Starting point for F-02's bundle budget.
- Story tests: 89 stories (70 component, 19 composition), 178 tests across the two themes, each with axe.
- Negative checks, each made and removed: a hex in CSS and in TypeScript, `bg-[#fff]`, `bg-(--status-error)`, `bg-hf-primary`, `p-5`, a reserved class in `.tsx` and `.ts`, and CSS `var(--status-error)` and `rgb()` all fail lint (phase 1); `--text-muted` changed to a lighter grey fails four light-theme contrast pairs (phase 1); a button without a name fails axe in both themes (phase 3); a remote Google Fonts `@import` added to a copy of the built Storybook fails `check:offline` (phase 5).
- First CI run with the new steps (run 49160764339, `develop`, commit `b18c718`): all jobs passed; the `node` job took 1 min 49 s, of which the new steps took 57 s (Chromium install 21 s, story tests 30 s, Storybook build 6 s, offline check under 1 s).
- Review of the composition stories (InviteFlow, UserTable, SuspendConfirmation, Shell, SiteForm) by a person in both themes: accepted 2026-12-13, no changes requested. F-01 is done.

`shadcn add` writes shadcn's own CSS variables into the CSS file `components.json` names: `src/styles/shadcn-scratch.css`, ignored by Git and imported by nothing, so those variables never reach the theme. `shadcn:prepare` creates it (with `@import "tailwindcss";`, which the CLI uses to detect Tailwind v4) on a fresh clone. `shadcn add` also runs `pnpm add` for each part's dependencies. Found during the build: `catalogMode: strict` does not block a new package (pnpm adds it to the catalog with a caret range and rewrites `pnpm-workspace.yaml`), and the base-nova parts now depend on the npm package `cn` (a replacement for `clsx` + `tailwind-merge`) and import their `cn` from it. So `shadcn add` runs only through the `shadcn:add` wrapper (`scripts/shadcn-add.ts`), which snapshots `pnpm-workspace.yaml`, `pnpm-lock.yaml` and the package's `package.json`, restores them after the CLI finishes, re-syncs `node_modules` with a frozen install, and reports every dependency the CLI wanted, for a person to decide; and the codemod rewrites `import { cn } from "cn"` to the package's own `src/lib/cn`, which knows the `hf-` theme names. `catalogMode: strict` stays, for pinned versions of packages already in the catalog.

### The contribution contract

`docs/design-system/CONTRIBUTING.md` lists what every new component needs before its item is done:

1. built on a shadcn part (run `shadcn:prepare`, `shadcn:add <part>`, the codemod, `pnpm format`, the patches) or written here; `hf-*` classes only; spacing on the token steps;
2. a guideline in `docs/design-system/components/<Name>.md` and in the claude.ai original;
3. stories for every variant and state; interactive components have a `play` function covering keyboard use; overlays have an `Open` story; both themes run in CI with axe;
4. every new colour pair registered in `test/contrast-pairs.ts` (the coverage guard fails otherwise);
5. reserved colours only through a `tones.ts` entry that cites the guideline line sanctioning it;
6. props follow the `x`/`onXChange` convention and the names already in use (`variant`, `size`, `tone`, `disabledReason`, `loading`); no prop takes a colour; a variable that holds class strings is named `…Class`, `…Classes`, `…ClassName` or `…Tone`, which is what the lint reads as classes;
7. exported from `src/index.ts`.

### Documents and decisions

- **ADR-0038 "Console components: shadcn/ui on Base UI, styled with Tailwind on design tokens"** (D-38): T1–T3 and R1–R4, the cost table, the per-role `hf-` theme naming, the codemod and patches, the reserved list in `tones.ts`, the two test runners. Links: refines ADR-0007.
- **CLAUDE.md**: §4 (`packages/design-system` line; `pnpm test:e2e` comment), §20.6 (component styles are Tailwind utilities on `hf-` theme names, components from shadcn/ui on Base UI, the reserved list in `tones.ts`), §17 (D-38), and the ADR and decision ranges in the reference list.
- **Architecture Design Document**: Table 24 (D-38) and the intro's decision count; the claude.ai original too.
- **`docs/design-system/README.md`**: "Using this system" describes the package, its three CSS exports, the Tailwind names and the contract; `components.css` stays as the reference styling for the key-screen HTML in `docs/screens/source/` and is marked reference only; the guideline count becomes 30.
- **Guidelines**: new for Icon, TextInput, Select, Combobox, Checkbox, Menu, TopBar, Dialog, ConfirmDialog, Tooltip, Notice, EmptyState, SecretField and Tag; Button, Field, DataTable, Tabs, SideNav, StatusChip and SeverityBadge gain a props table and their keyboard behaviour; `DataTable.md` changes "Dense, sortable lists" to "Dense lists; sorting arrives with the first list whose API sorts"; the new `Tooltip.md` records the disabled-button exception. Each change goes to the design system's claude.ai original too.
- **`docs/backlog.md`**: F-02's acceptance criteria gain the offline check on the console build (CUJ 5).

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| shadcn registry content is not pinned: the CLI version is, but `shadcn add` fetches current registry source | Later items receive different code; third-party code enters the repository | Every `shadcn add` diff is reviewed as third-party code in its PR; `shadcn:prepare && add && codemod && patches` reproduces `ui/`, so an upgrade is a reviewable diff; unknown classes fail lint |
| The codemod maps a class to a valid but wrong `hf-*` class | A component uses the wrong token silently | The complete mapping table is reviewed once and has a unit test; the colour-coverage guard and contrast pairs catch unregistered combinations |
| SecretField holds a one-time credential | The code leaks through logs, storage, fixtures, devtools or error reports | The value lives only in component state, is never logged, persisted or sent to error reporting, stories use only an obviously fake value (`ABCD-1234`),, is cleared on unmount, and Copy uses `navigator.clipboard.writeText` only |
| axe checks structure and text contrast, not non-text contrast or screen-reader behaviour | A focus ring or icon below 3:1, or a broken announcement, passes axe | Non-text pairs are in the token contrast check with the coverage guard; `play` functions test keyboard behaviour; screen-reader behaviour comes from Base UI |
| Base UI changes behaviour in a release | Keyboard or ARIA regressions | Pinned version; every story's `play` function and axe run in CI on each upgrade |
| Two style vocabularies in the docs (`components.css` reference vs package classes) | The key-screen HTML and the package look different over time | `components.css` is marked reference only; the package is what ships; the drift report after M1 (`/egm:egm-drift-report`, CLAUDE.md §5.1 step 7) compares them |
| Bundle size from Base UI, Tailwind and fonts | Slower first load (NFR-01: first load < 3 s on site LAN) | Only used components are imported; the build notes record the measured size; F-02 sets the bundle budget in CI |
| `shadcn add` needs the online registry | It does not work offline | Only at development time; the copied source is committed; builds and installs never call it |
| Storybook and Vitest browser mode lag Vite or React releases | Blocks dependency upgrades | Dev-only; upgrades are their own PRs with `test:stories` as the gate |

## Alternatives Considered

The options below were put to the author while drafting and reviewing this design. In each group, option A is the chosen one and the others are rejected; S1 was settled in the M0/M1 brainstorm. Rejection reasons are recorded in ADR-0038 (S1 in the RFC).

### Component foundation (T1, R1)

#### Alternative T1-A (chosen): shadcn/ui on Base UI, Tailwind v4, codemod

*   **Pros**: Base UI behaviour for every M1 pattern, including a multiple-selection combobox; ready component structure; `shadcn add` for the generic parts later items may want; Tailwind's way of working.
*   **Cons**: the costs listed under R1.

#### Alternative T1-B: Native elements, no library

*   **Pros**: No dependency and the smallest bundle; native `<dialog>` with `showModal()` traps focus, the Popover API and CSS anchor positioning place menus and tooltips.
*   **Cons**: the combobox and multi-select patterns (active descendant, typeahead, announcements that differ between NVDA, JAWS and VoiceOver) would be ours to build and keep working; axe checks structure, not behaviour.
*   **Reason for Rejection**: Rejected by author (ADR-0038): Base UI supplies keyboard, focus and ARIA behaviour for the components every M1 screen depends on.

#### Alternative T1-C: React Aria Components (Adobe)

*   **Pros**: Covers ComboBox, Select, multiple-selection ListBox, Menu, Dialog, Tooltip and a keyboard-navigable Table; internationalisation built in.
*   **Cons**: 7.4 MB install size; its own API conventions for every component author; it dictates markup structure.
*   **Reason for Rejection**: Rejected by author (ADR-0038): shadcn's Base UI variant covers the M1 components and gives later items a copy-into-the-repository workflow.

#### Alternative T1-D: Base UI with `hf-` CSS, shadcn read once as a reference

*   **Pros**: Base UI behaviour without Tailwind; styling ported from the token-only rules in `components.css`; no codemod, scratch file, Tailwind lint or convention change; the Keycloak pages use the same CSS.
*   **Cons**: about 20 components' CSS written by hand; no shadcn workflow for later items.
*   **Reason for Rejection**: Rejected by author at R1, after the review's full cost table (ADR-0038): Tailwind's way of working and the shadcn parts later items may want outweigh the costs.

#### Alternative T1-E: Tailwind v4 with shadcn imported once, no CLI afterwards

*   **Pros**: keeps Tailwind; removes the codemod, scratch file, patches and registry drift.
*   **Cons**: the Tailwind rules remain (per-role names, spacing, split exports, the convention change); later items adapt any shadcn part by hand.
*   **Reason for Rejection**: Rejected by author at R1 (ADR-0038): later items keep `shadcn add`.

#### Alternative T1-F: Radix UI primitives

*   **Pros**: Small, unstyled primitives for dialog, popover, tooltip, menu and select.
*   **Cons**: no combobox, so the timezone and site-scope pickers would still be built by hand.
*   **Reason for Rejection**: Not offered to the author at T1: it combines T1-B's hardest work with a dependency.

### Colour names in component code (T2)

#### Alternative T2-A (chosen): Our token names only, per role, with a codemod

*   **Pros**: one vocabulary in code, CLAUDE.md, the guidelines and the contrast check; lint allows exactly our names, each only in its role.
*   **Cons**: a codemod run and review after each `shadcn add`.

#### Alternative T2-B: Map shadcn's variable names onto our tokens

*   **Pros**: `shadcn add` output picks up our colours without class edits.
*   **Cons**: two vocabularies; several names do not map one to one (shadcn's `accent` is a hover background, ours the interactive colour); a component using `destructive` for anything but a danger action silently uses the reserved red, and a wrong alias is invisible because the class name still looks right.
*   **Reason for Rejection**: Rejected by author (ADR-0038): one vocabulary and a lint that allows exactly our names are worth a codemod run.

### Gallery and test runner (T3, R4)

#### Alternative T3-A (chosen): Storybook 11 with `addon-vitest`

*   **Pros**: `play` functions and per-theme axe as tests in Chromium without a harness of our own; prop controls and docs for reviewers.
*   **Cons**: a large dev-only toolchain; a second browser-test runner next to the console's Playwright Test (R4).

#### Alternative T3-B: Our own Vite gallery app with Playwright

*   **Pros**: a few hundred lines; a route per component and story, a `?theme=` switch, Playwright with `@axe-core/playwright`; one runner for the repository.
*   **Cons**: no prop controls, docs pages or interactive axe panel; we maintain the route registry.
*   **Reason for Rejection**: Rejected by author (ADR-0038): `addon-vitest` gives the per-theme `play` and axe harness the gallery needs.

#### Alternative T3-C: Storybook with stories tested by Playwright Test against `storybook-static`

*   **Pros**: one runner and one axe integration for the repository, matching CLAUDE.md §20.9 as written.
*   **Cons**: `play` functions are not run as tests; interaction tests live apart from the stories; we maintain a crawler over Storybook's story index.
*   **Reason for Rejection**: Rejected by author at R4 (ADR-0038): Storybook's official `addon-vitest` keeps interaction tests with the stories.

### Tokens (R2)

#### Alternative R2-A (chosen): A generated copy checked by `pnpm check:docs`

*   **Pros**: the package reads nothing outside its folder; no build context needs an exception.
*   **Cons**: a fourth copy of the tokens and a sync step; a departure from the RFC's "imported, not copied".

#### Alternative R2-B: Import `docs/design-system/tokens.css` directly

*   **Pros**: one file, matching the RFC; no sync step.
*   **Cons**: the package reaches outside its folder; F-02's console image needs `!docs/design-system/tokens.css` in `.dockerignore` (tested and working).
*   **Reason for Rejection**: Rejected by author at R2 (ADR-0038): the package stays self-contained.

### Reserved colour for the error Notice (R3)

#### Alternative R3-A (chosen): The Field treatment

*   **Pros**: a form-level error looks like a field-level error.
*   **Cons**: a third non-status use of the reserved red, which later components may cite.

#### Alternative R3-B: A neutral Notice

*   **Pros**: rule 22 stays as narrow as §20.6 wrote it.
*   **Cons**: an API error that belongs to no field is less visually urgent than a field error.
*   **Reason for Rejection**: Rejected by author at R3 (ADR-0038).

### Supporting tools (backlog "the design must decide")

| Decision | Chosen | Rejected alternative and reason |
| --- | --- | --- |
| Font source and pinning | `@fontsource` packages in the catalog | Vendored `woff2` files committed to the repository: no version or integrity tracking through the lockfile, and updates by hand |
| Icon library and version | `lucide-react` 1.91.0 | Phosphor icons: CLAUDE.md §20.4 and §20.5 already name Lucide icons for every status |
| Contrast-check tool | Token-level test with `culori`, plus the coverage guard | axe only: it checks text contrast on rendered pages, not non-text contrast (WCAG 1.4.11), and reports translucent backgrounds as incomplete |
| CSS lint tool | Stylelint 18 | ESLint with a CSS language plugin: CSS rules for colour literals and custom-property values are less complete than Stylelint's `color-no-hex` and `declaration-property-value-disallowed-list` |

### Settled before this design

#### Alternative S1: All 16 design-system components in F-01

*   **Pros**: Every guideline in `docs/design-system/components/` gets its implementation at once.
*   **Cons**: Nine of the sixteen have no screen that uses them before M2–M5, so their props would be guessed and later rewritten.
*   **Reason for Rejection**: Rejected by author in the M0/M1 brainstorm (`RFC-m1-identity-tenancy.md`): props would be guessed before any screen uses them. The contribution contract applies the same requirements to later items.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Versions: every new npm dependency is added to the pnpm catalog at the version below (checked 2026-12-13) and pinned exactly there (ADR-0025). If a newer patch release exists on the day of the build, the builder may pin it instead, provided its peer-dependency ranges accept the other catalog versions; the change is noted in the PR.

### Build order

Each phase ends with a check that must pass before the next starts. Each file entry starts in one phase. Entries marked "grows" gain content in the phase named beside them.

1. **Tooling, tokens and lint.** Files 1–4, 6, 7, 9, 10, 12–16, 17 (`tones.ts`; `index.ts` grows in phases 3 and 4), 18 (the `unit` project; grows in phase 3), 23, 24 (token and control pairs; grows in phase 4), 26, 32, 38 (F-01 to `building`; grows in phase 6), 41. Check: `pnpm test`, `pnpm typecheck` and `pnpm check:docs` pass; `pnpm lint` passes on the clean tree and reports an error for each deliberate probe (a hex in CSS, a hex in TypeScript, `bg-[#fff]`, `bg-(--status-error)`, `bg-hf-primary`, `p-5`, a reserved class in a `.tsx` file and in a `.ts` file outside `tones.ts`), probes removed afterwards and the results noted in the PR.
2. **shadcn and the codemod.** Files 11, 22, 25, then file 21's `button` and `tooltip` parts (grows in phase 4) through `shadcn:prepare`, `shadcn add`, the codemod, the patches and `pnpm format`. Check: the codemod test passes; `pnpm lint` and `pnpm typecheck` pass on the generated files; `git diff --exit-code` shows `src/lib/cn.ts` unchanged, and `package.json` uses only `catalog:` specifiers; running `shadcn:patch` twice in a row succeeds.
3. **Storybook and the browser harness.** Files 17 (grows in phase 4), 19, 20, file 18's story projects, and Icon, Button and Tooltip in files 27 and 28 (both grow in phase 4). Local setup: `pnpm --filter @humanagi/design-system exec playwright install chromium`. Check: `pnpm test:e2e` runs both themes with axe and passes; a deliberately broken story (a button without an accessible name) fails it, noted in the PR.
4. **Components and their stories.** File 21's remaining parts, the remaining components and stories in files 27 and 28, their exports in file 17, their contrast pairs in file 24, and their guidelines (file 37). Check: `pnpm test`, `pnpm test:e2e`, `pnpm lint` and `pnpm typecheck` pass.
5. **Composition stories, offline check, bundle probe, CI.** Files 5, 8, 29–31. Check: the CI `node` job passes on `develop` (the working branch); the human approver's review of the five composition stories in both themes is noted in the PR.
6. **Documents.** Files 33–36, 38 (F-02's criterion; F-01 to `done`), 39, 40. Check: `pnpm check:docs` passes.

### Target Files to Create/Modify

#### Repository

##### 1. `pnpm-workspace.yaml` (Modify)

*   **Type / Scope**: catalog and settings.
*   **Proposed Changes**:
    *   `catalogMode: strict`, so `pnpm add` (including the one `shadcn add` runs) writes `catalog:` specifiers and fails on any package not in the catalog;
    *   catalog, sorted by name: runtime `@base-ui/react` 1.9.0, `@fontsource/roboto` 5.3.1, `@fontsource/roboto-mono` 5.3.1, `class-variance-authority` 0.7.1, `clsx` 2.1.1, `lucide-react` 1.91.0, `tailwind-merge` 3.7.3, `tailwindcss` 4.3.5, `tw-animate-css` 1.4.0; development `@tailwindcss/vite` 4.3.5, `shadcn` 4.24.1, `storybook` 11.0.5, `@storybook/react-vite` 11.0.5, `@storybook/addon-a11y` 11.0.5, `@storybook/addon-vitest` 11.0.5, `@vitest/browser` 5.1.2, `@vitest/browser-playwright` 5.1.2, `playwright` 1.66.0, `culori` 4.0.2, `@types/culori` 4.0.1, `postcss` 8.5.35, `eslint-plugin-better-tailwindcss` 4.12.0, `stylelint` 18.2.0. `tsx` is already in the catalog.

##### 2. `package.json` (Modify, repository root)

*   **Type / Scope**: scripts and root dev dependencies.
*   **Proposed Changes**:
    *   `lint`: `eslint . && stylelint "**/*.css" && prettier --check .`;
    *   `test:e2e`: `pnpm --filter @humanagi/design-system test:stories` (CLAUDE.md §4; F-02 adds the console's Playwright Test suite);
    *   dev dependencies `eslint-plugin-better-tailwindcss`, `stylelint` and `tailwindcss` (catalog), so the lint plugin resolves the catalog's Tailwind version.

##### 3. `eslint.config.js` (Modify)

*   **Type / Scope**: lint rules for TypeScript and Tailwind classes.
*   **Proposed Changes**:
    *   `ignores` adds `**/storybook-static/**`;
    *   for `**/*.ts` and `**/*.tsx` outside `docs/`: `no-restricted-syntax` on string literals and template elements matching a hex colour (`#` followed by 3, 4, 6 or 8 hex digits at a word boundary), a colour function (`rgb(`, `rgba(`, `hsl(`, `oklch(`, `color-mix(`), or any of `--status-`, `--sev-`, `-hf-status-`, `-hf-sev-`, message "Use a design token (rule 21) or a tones.ts treatment (rule 22)". Suppress a false positive (for example the anchor `#add`) with `// eslint-disable-next-line no-restricted-syntax -- <reason>`;
    *   for `packages/design-system/**` and `apps/console/**`, files `**/*.{ts,tsx}`: the `better-tailwindcss` plugin with `settings["better-tailwindcss"] = { entryPoint: "packages/design-system/src/styles/theme.css", callees: ["cn", "cva"], variables: ["^.*(Class|Classes|ClassName|Tone)$", "^(statusTone|severityTone|dangerAction|fieldError|alarmBadge|noticeError|dangerMenuItem)$"] }`, so only `cn` and `cva` calls, `className` attributes and variables named for classes (object values included) are read as class lists, and ordinary text such as "Collapse menu" is not; and:
        *   `no-unknown-classes`: error;
        *   `no-restricted-classes`: error for an arbitrary value in a utility that carries a design token (colour, spacing, type, radius, shadow: `bg`, `text`, `border`, `ring`, `outline`, `fill`, `stroke`, `shadow`, `rounded`, the spacing utilities, `font`, `leading`, `tracking`, `decoration`) after the last variant, and for an arbitrary variable (`(`…`)`) in any utility except `(--anchor-width)`, `(--anchor-height)`, `(--available-width)`, `(--available-height)` and `(--transform-origin)`. Layout and size utilities (grid templates, `calc()` sizes from Base UI's popup variables, `max-w-[calc(100%-2rem)]`) may use arbitrary values: they carry no design value. Narrowed during phase 4, when the 17 new parts showed eleven such layout values and no token-bearing one; any colour class with an opacity modifier (`/` after an `hf-` colour), any spacing class (`p`, `px`, `py`, `pt`, `pr`, `pb`, `pl`, `m` and its sides, `gap`, `gap-x`, `gap-y`, `space-x`, `space-y`) whose step is not 0, 1, 2, 3, 4, 6, 8 or 12, and any class containing `-hf-status-` or `-hf-sev-` (message "Reserved status/severity colour (rule 22): use a tones.ts treatment"). Arbitrary variants (`data-[…]:`, `has-[…]:`, `group-data-[…]/…:`) are allowed;
    *   an override for exactly `packages/design-system/src/reserved/tones.ts` re-declares `no-restricted-syntax` without the four reserved substrings and `no-restricted-classes` without the reserved-class pattern. Neither rule is set to `"off"`: flat config replaces a rule's options per file, so turning it off would also drop the hex, colour-function, arbitrary-value and spacing checks there.

##### 4. `stylelint.config.mjs` (Create, repository root)

*   **Type / Scope**: CSS lint.
*   **Proposed Changes**:
    *   rules: `color-no-hex: true`, `color-named: "never"`, `function-disallowed-list: ["rgb", "rgba", "hsl", "hsla", "oklch", "color-mix"]`, and `declaration-property-value-disallowed-list` rejecting `var(--status-…)` and `var(--sev-…)` in any declaration;
    *   `ignoreFiles`: `docs/**`, `workers/**`, `edge/**`, `**/.venv/**`, `**/node_modules/**`, `**/dist/**`, `**/coverage/**`, `**/storybook-static/**`, `packages/design-system/src/styles/tokens.css` (the generated copy), `packages/design-system/src/styles/shadcn-scratch.css`;
    *   an override allows `var(--status-…)` and `var(--sev-…)` in `packages/design-system/src/styles/theme.css`, where the reserved theme names are registered;
    *   no shared config is extended, so Tailwind's at-rules need no exceptions.

##### 5. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope**: CI.
*   **Proposed Changes**: in the `node` job, after `pnpm test`:
    *   `pnpm --filter @humanagi/design-system exec playwright install --with-deps chromium`;
    *   `pnpm test:e2e`;
    *   `pnpm --filter @humanagi/design-system build-storybook`, then `pnpm --filter @humanagi/design-system check:offline`.

##### 6. `.gitignore` (Modify)

*   **Proposed Changes**: add `storybook-static/`, `**/__screenshots__/` (Vitest browser-mode failure screenshots) and `packages/design-system/src/styles/shadcn-scratch.css`.

##### 7. `.prettierignore` (Modify)

*   **Proposed Changes**: add `storybook-static/` and `packages/design-system/src/styles/tokens.css` (generated: a one-line header followed by the unchanged bytes of `docs/design-system/tokens.css`).

##### 8. `tools/check-workspace-tests.mjs` (no change)

*   **Proposed Changes**: none; listed because `packages/design-system` keeps a `test` script, which this check requires.

##### 9. `tools/check_doc_drift.py` and `tools/test_check_doc_drift.py` (Modify)

*   **Type / Scope**: the token-copy check (R2).
*   **Proposed Changes**: a new `check_token_copy(root)` reads `docs/design-system/tokens.css` and `packages/design-system/src/styles/tokens.css`, checks that the copy is exactly the header line `/* GENERATED from docs/design-system/tokens.css by sync-tokens.ts. Do not edit. */` a newline, and the source bytes, and otherwise returns an error naming the file and saying to run `pnpm --filter @humanagi/design-system sync:tokens`; a missing copy returns an error rather than raising; `run()` calls it. `tools/test_check_doc_drift.py` adds the copy's path to its `FILES` fixture list. Tests: an equal copy passes; a changed byte, a missing header and a missing copy fail.

#### Design-system package

##### 10. `packages/design-system/package.json` (Modify)

*   **Type / Scope**: workspace manifest.
*   **Proposed Changes**:
    *   `exports`: `"."` → `./src/index.ts`, `"./theme.css"` → `./src/styles/theme.css`, `"./tokens.css"` → `./src/styles/tokens.css`, `"./fonts.css"` → `./src/styles/fonts.css`;
    *   `peerDependencies`: `react`, `react-dom` (catalog ranges), so the package never brings its own React; `react` and `react-dom` are also dev dependencies, so the package's tests can run;
    *   `dependencies` (all `catalog:`): `@base-ui/react`, `@fontsource/roboto`, `@fontsource/roboto-mono`, `class-variance-authority`, `clsx`, `lucide-react`, `tailwind-merge`, `tailwindcss`, `tw-animate-css`;
    *   `devDependencies` (all `catalog:`): `@tailwindcss/vite`, `shadcn`, `storybook`, `@storybook/react-vite`, `@storybook/addon-a11y`, `@storybook/addon-vitest`, `@vitest/browser`, `@vitest/browser-playwright`, `playwright`, `culori`, `@types/culori`, `postcss`, `tsx`, `react`, `react-dom`, `@types/react`, `@types/react-dom`, `vite`, plus the existing `@types/node`, `typescript`, `vitest`;
    *   scripts (the existing `typecheck: tsc -p tsconfig.json` is unchanged):
        *   `test`: `vitest run --project unit`;
        *   `test:stories`: `vitest run --project stories-dark --project stories-light`;
        *   `storybook`: `storybook dev -p 6006 --no-open`;
        *   `build-storybook`: `storybook build -o storybook-static`;
        *   `sync:tokens`: `tsx scripts/sync-tokens.ts`;
        *   `shadcn:prepare`: `tsx scripts/shadcn-prepare.ts`;
        *   `shadcn:add`: `tsx scripts/shadcn-add.ts <parts…>` (runs `shadcn add <parts> --yes --silent` and restores the dependency files; see "The codemod");
        *   `shadcn:codemod`: `tsx scripts/shadcn-codemod.ts` (with no arguments it processes every file in `src/components/ui/`; given paths, it resolves them relative to the package, so the command works the same through `pnpm --filter` from the repository root);
        *   `shadcn:patch`: `tsx scripts/shadcn-patch.ts` (applies `scripts/shadcn-patches/*.patch` with `git apply`, skipping patches already applied);
        *   `check:offline`: `tsx scripts/check-offline-assets.ts storybook-static`;
        *   `bundle:probe`: `tsx scripts/bundle-probe.ts`.

##### 11. `packages/design-system/components.json` (Create)

*   **Type / Scope**: shadcn CLI configuration.
*   **Proposed Changes**: `style: "base-nova"` (Base UI), `rsc: false`, `tsx: true`, `iconLibrary: "lucide"`, `tailwind: { css: "src/styles/shadcn-scratch.css", baseColor: "neutral", cssVariables: true }`, `aliases: { components: "@/components", ui: "@/components/ui", utils: "@/lib/cn", lib: "@/lib", hooks: "@/hooks" }`.

##### 12. `packages/design-system/tsconfig.json` (Modify)

*   **Proposed Changes**: extends the base; `module: "ESNext"`, `moduleResolution: "Bundler"`, `jsx: "react-jsx"`, `lib: ["ES2023", "DOM", "DOM.Iterable"]`, `types: ["node", "vite/client", "@vitest/browser-playwright"]` (matching `apps/console`, which needs `vite/client` for CSS imports; in Vitest 5 the Playwright provider's types come from `@vitest/browser-playwright`); `include`: `src`, `test`, `scripts`, `.storybook/*.ts`, `.storybook/*.tsx`, `vitest.config.ts` (explicit globs: TypeScript's `include` skips dot-folders named as a plain directory); `paths: { "@/*": ["./src/*"] }` for the shadcn CLI only (the codemod replaces `@/` imports with relative paths). The base strictness (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`) stays on for every file, `ui/*` included; generated code that does not compile is fixed by a codemod rule or a patch.

##### 13. `packages/design-system/scripts/sync-tokens.ts` (Create)

*   **Proposed Changes**: exports `syncTokens(sourcePath: string, destPath: string): void`, which writes the header line of file 9, a newline, and the source bytes unchanged; the CLI calls it with `docs/design-system/tokens.css` and `src/styles/tokens.css` (paths resolved from the script's location).

##### 14. `packages/design-system/src/styles/tokens.css` (Create, generated) and `src/styles/fonts.css` (Create)

*   **Proposed Changes**: `tokens.css` is the output of file 13, committed. `fonts.css` imports `@fontsource/roboto/400.css`, 500, 600, 700 and `@fontsource/roboto-mono/400.css`, 500, and nothing else.

##### 15. `packages/design-system/src/styles/theme.css` (Create)

*   **Type / Scope**: the Tailwind entry point and theme.
*   **Proposed Changes**, in order:
    *   `@import "./tokens.css";` and `@import "./fonts.css";` (unlayered, before Tailwind's layers);
    *   `@import "tailwindcss";` and `@import "tw-animate-css";`
    *   `@source "../";` and `@source "../../.storybook";` so Tailwind scans the package's components and the Storybook decorator wherever the theme is imported;
    *   `@theme { --color-*: initial; --shadow-*: initial; --text-*: initial; --font-*: initial; --radius-*: initial; }` clearing Tailwind's defaults (the numeric `--spacing` scale stays);
    *   `@theme inline { … }`: one entry per row of the Technical Plan's namespace table (for example `--background-color-hf-surface: var(--bg-surface);`, `--text-color-hf-muted: var(--text-muted);`, `--ring-color-hf-focus: var(--focus-ring);`), the status tints and the danger hover tint (`--background-color-hf-status-<state>-tint: color-mix(in srgb, var(--status-<state>) 14%, transparent);`, `--background-color-hf-status-error-hover: color-mix(in srgb, var(--status-error) 12%, transparent);`), the radii written literally as the token values (`--radius-sm: 4px; --radius-md: 6px; --radius-lg: 10px; --radius-xl: 14px;`, so no theme entry refers to a same-named custom property), `--shadow-hf-overlay: var(--shadow-overlay);`, the size entries (`--spacing-control-md: var(--control-md);` …), the font families as `--font-ui` and `--font-data` with the token values written literally (classes `font-ui`, `font-data`; the token file keeps `--font-sans` and `--font-mono` for plain-CSS users), and one font-size entry per §20.2 type style, each with its line height, weight and tracking. A unit test (file 24) checks that the literal radius and font values equal the tokens;
    *   `@utility text-label { … }` with the `label` style's size, line height, weight, 0.06em tracking and uppercase;
    *   base layer: `html { background: var(--bg-canvas); color: var(--text-primary); font: 400 14px/20px var(--font-sans); }` and `:focus-visible` on `a`, `button`, `input`, `select`, `textarea`, `[role="button"]` and `[tabindex]` with a 2 px `--focus-ring` outline at 2 px offset.

##### 16. `packages/design-system/src/lib/cn.ts` and `scripts/shadcn-prepare.ts` (Create)

*   **Proposed Changes**:
    *   `cn(...inputs)` = `twMerge(clsx(inputs))`, with `extendTailwindMerge` configured with the theme keys: colours per namespace (`hf-*`), font sizes (`display`, `h1`, `h2`, `h3`, `body`, `body-strong`, `small`, `data-xl`, `data`, and the `text-label` utility), radii, shadows and size entries, so `text-hf-primary` and `text-body` are not treated as conflicting;
    *   `shadcn-prepare.ts` creates `src/styles/shadcn-scratch.css` containing `@import "tailwindcss";` if it is missing.

##### 17. `packages/design-system/src/index.ts` (Modify) and `src/reserved/tones.ts` (Create)

*   **Proposed Changes**:
    *   `index.ts` replaces the F-00 placeholder `PACKAGE_NAME` with exports of every public component in file 27 and its props type;
    *   `tones.ts` (phase 1) exports `statusTone`, `severityTone`, `dangerAction`, `fieldError`, `alarmBadge` and `noticeError` as `as const` maps of full class literals, typed so a missing status or severity fails the type check, each entry with its sanctioning guideline line in a comment (Technical Plan, Reserved colours).

##### 18. `packages/design-system/vitest.config.ts` (Create)

*   **Type / Scope**: test projects.
*   **Proposed Changes**: phase 1 creates it with the `unit` project (Node; `test/**/*.test.ts`, `scripts/**/*.test.ts`); phase 3 adds `stories-dark` and `stories-light`: the `storybookTest({ configDir: ".storybook" })` plugin (which applies Storybook's `viteFinal`, so `@tailwindcss/vite` is registered there only, not again here), browser mode with the `@vitest/browser-playwright` provider, `chromium`, headless, each with its theme `define` (file 20).

##### 19. `packages/design-system/.storybook/main.ts` and `preview.tsx` (Create)

*   **Type / Scope**: Storybook 11 configuration.
*   **Proposed Changes**:
    *   `main.ts`: framework `@storybook/react-vite` (which brings its React plugin); stories `../src/**/*.stories.tsx`; addons `@storybook/addon-a11y`, `@storybook/addon-vitest`; `viteFinal` adds `@tailwindcss/vite` once; `core: { disableTelemetry: true }`.
    *   `preview.tsx`: imports `../src/styles/theme.css`; `globalTypes.theme` (`dark`, `light`) with a toolbar switch; `initialGlobals: { theme: "dark" }`; a decorator that sets `document.documentElement.dataset.theme` from the global and wraps the story in a `bg-hf-canvas p-8` block; `parameters.a11y.test = "error"`, so an axe violation fails the story's test.

##### 20. Theme per story project (no setup files)

*   **Proposed Changes**: each Vitest story project sets `define: { "import.meta.env.HF_STORY_THEME": "<theme>" }`, and `preview.tsx` takes `initialGlobals.theme` from it (dark when unset, as in the Storybook UI), so the same stories run once per theme. Changed during the build: the design first used per-theme setup files calling `setProjectAnnotations`, which Storybook 11 refuses (`SB_ADDON_VITEST_0002`), because `addon-vitest` applies the project annotations itself.

##### 21. `packages/design-system/src/components/ui/*.tsx` (Create through `shadcn add`, the codemod and patches)

*   **Type / Scope**: internal parts, not exported from `src/index.ts`.
*   **Proposed Changes**: phase 2 adds `button` and `tooltip`; phase 4 adds `field input label select combobox checkbox table tabs dropdown-menu avatar dialog alert-dialog alert empty`. The CLI adds their registry dependencies (`input-group`, `separator`, `textarea`). Each run: `pnpm --filter @humanagi/design-system shadcn:prepare`, then `pnpm --filter @humanagi/design-system shadcn:add <parts>` (the wrapper), then `pnpm --filter @humanagi/design-system shadcn:codemod` (no arguments: every file in `src/components/ui/`), then `pnpm format`, then `pnpm --filter @humanagi/design-system shadcn:patch`. Patches are cut against the formatted source, so formatting comes before them (found in phase 4: patch 0001, cut before formatting, no longer applied). The wrapper runs the CLI with `--yes --overwrite` and stdin closed, because the CLI otherwise stops to ask about registry dependencies already present (`button`); it snapshots every part already in `ui/` and restores them afterwards, so `--overwrite` never replaces a committed, patched part. Afterwards `git diff --exit-code packages/design-system/src/lib/cn.ts` passes and `packages/design-system/package.json` uses only `catalog:` specifiers. The shadcn `sidebar` part is not added (SideNav is written in this package, not generated by shadcn).

##### 22. `packages/design-system/scripts/shadcn-patch.ts` and `scripts/shadcn-patches/` (Create)

*   **Proposed Changes**: for each `*.patch` in name order, skips it when `git apply --reverse --check` succeeds (already applied), otherwise applies it with `git apply` and fails with the patch name if it does not apply; a missing folder means no patches. The folder holds a `.gitkeep` so Git tracks it. During phases 2–4, a manual fix that one part needs is saved as a patch; a fix that several parts need becomes a codemod rule (file 25).

##### 23. `packages/design-system/test/cn.test.ts` (Create) and `src/index.test.ts` (Delete)

*   **Proposed Changes**: `cn("text-hf-primary", "text-body")` keeps both; `cn("text-hf-primary", "text-hf-muted")` keeps the last; `cn("p-4", "p-6")` keeps `p-6`. `src/index.test.ts`, the F-00 placeholder test, is deleted.

##### 24. `packages/design-system/test/contrast.test.ts`, `test/contrast-pairs.ts` and `test/colour-coverage.test.ts` (Create)

*   **Type / Scope**: the contrast check and its coverage guard.
*   **Proposed Changes**:
    *   **parsing**: `postcss` parses the generated `tokens.css` and `src/styles/theme.css`. Theme names resolve to tokens through `theme.css`'s `@theme inline` entries (`--background-color-hf-surface: var(--bg-surface)` and the tint entries), so the test needs no second hand-written map, and a broken theme entry fails the "pair names a token that does not exist" guard. The test also checks that `theme.css`'s literal radius and font values equal the tokens. The theme-independent `:root` block (fonts, spacing, radii, sizes) is merged into both maps; the `:root, [data-theme="dark"]` block gives the dark map; the light map is the dark map overridden by the `[data-theme="light"]` block. `var(--x)` references resolve recursively; colours parse with `culori`; a colour with alpha, or a pair's tint (`{ tint: "status-error", percent: 14, over: "hf-surface" }`, the `color-mix(in srgb, var(--c) 14%, transparent)` of §20.4), is composited over its background before measuring.
    *   **pairs**, as a literal table in theme names, each checked in both themes (minimum in brackets):
        *   tokens and controls (phase 1): `hf-primary`, `hf-secondary` and `hf-muted` on `hf-canvas`, `hf-surface`, `hf-raised` and `hf-overlay` (4.5); `hf-primary` on `hf-accent-soft` (4.5); `hf-accent` link text on `hf-surface` and `hf-overlay` (4.5); `hf-on-accent` on `hf-accent` (4.5); `hf-control` border on `hf-surface`, `hf-raised` and `hf-overlay` (3); `hf-focus` ring on `hf-canvas`, `hf-surface` and `hf-overlay` (3);
        *   Field and Notice errors: `hf-status-error` text and icon on `hf-surface`, `hf-raised` and `hf-overlay` (4.5 text, 3 icon); `hf-status-error` control border on `hf-raised` (3);
        *   Button `danger`: `hf-status-error` text and border on `hf-surface` and `hf-raised` (4.5, 3);
        *   StatusChip, each of the eight tinted states: `hf-primary` text on the state's `-tint` over `hf-surface` and `hf-raised` (4.5); the state's icon colour on the same tints (3); Offline (hollow, no tint): `hf-status-offline` outline on `hf-surface` and `hf-raised` (3), and `hf-secondary` text on the same backgrounds (4.5), following `components.css`'s Offline rule (the `text-primary` label of §20.6 applies to the tinted states);
        *   SeverityBadge: each severity colour as text and border on `hf-surface` and `hf-raised` (4.5); Critical filled: `hf-on-accent` on `hf-sev-critical` (4.5);
        *   Button `danger` hover: `hf-status-error` text on the `hf-status-error-hover` tint over `hf-surface` (4.5);
        *   SideNav: `hf-accent` icon and `hf-primary` text on `hf-accent-soft` (3, 4.5); the alarm badge: `hf-sev-alarm` fill on `hf-surface` (3) and `hf-on-accent` count text on `hf-sev-alarm` (4.5);
        *   Menu: `hf-primary` item text on `hf-overlay` and on the `hf-raised` highlight (4.5);
        *   Tag: `hf-primary` text and `hf-secondary` icon on `hf-raised` (4.5, 3);
        *   Tabs: `hf-accent` underline on `hf-surface` (3);
    *   a failure names the pair, the theme, the ratio to two decimals and the minimum; a guard test fails if a pair names a token that does not exist;
    *   **coverage guard**: scans `src/**/*.{ts,tsx}` for colour classes (`bg-hf-*`, `text-hf-*`, `border-hf-*`, `ring-hf-*`, `outline-hf-*`) and fails when a colour appears in no registered pair, naming the file and the class; its exemption list holds only `hf-subtle` (decorative, CLAUDE.md §20.3).

##### 25. `packages/design-system/scripts/shadcn-codemod.ts` and `scripts/shadcn-codemod.test.ts` (Create)

*   **Type / Scope**: the codemod and its test.
*   **Proposed Changes**: `export function transform(source: string, file: string): { output: string; reports: { line: number; cls: string; reason: string }[] }` implementing every rule and the complete mapping table in the Technical Plan ("The codemod"); the CLI reads and rewrites each file given (or every file in `src/components/ui/` when given none) and prints the reports; it always exits 0, and `pnpm lint` fails on any class the codemod could not map. The test feeds a fixture containing every mapped class, `data-[size=sm]:bg-muted` (variant kept, colour mapped), `focus-visible:ring-[3px]`, `w-(--anchor-width)` (unchanged), `bg-destructive`, `aria-invalid:border-destructive`, a `dark:` class, `bg-input/30`, `shadow-md` on a popover and on a card, `text-sm`, `gap-1.5`, `pr-18`, `h-9`, and `@/lib/cn` and `@/components/ui/button` imports, and checks the output and every report.

##### 26. `packages/design-system/scripts/sync-tokens.test.ts` (Create)

*   **Proposed Changes**: `syncTokens` writes the header, a newline and the source bytes to a temporary path; running it again changes nothing.

##### 27. `packages/design-system/src/components/*.tsx` (Create)

*   **Type / Scope**: the public components, one file each: `Button`, `Icon`, `Field`, `TextInput`, `Select`, `Combobox`, `Checkbox`, `DataTable`, `Tabs`, `SideNav`, `TopBar`, `Dialog`, `ConfirmDialog`, `Tooltip`, `Menu`, `Notice`, `EmptyState`, `SecretField`, `Tag`, `StatusChip`, `SeverityBadge`, plus `FieldContext` (exported for later controls).
*   **Proposed Changes**: props and behaviour as the Technical Plan's component table and props block state. Each composes the internal parts of file 21 (SideNav, TopBar, Icon, SecretField, Tag, StatusChip and SeverityBadge are written in this package without a shadcn part); reserved treatments come only from `tones.ts`. SecretField keeps its value only in props and state, never logs it, and its stories use only the fake value `ABCD-1234` from the synthetic fixture.

##### 28. `packages/design-system/src/components/*.stories.tsx` (Create)

*   **Type / Scope**: stories, one file per component.
*   **Proposed Changes**: one story per variant and state (for example Button: four variants × three sizes, disabled with reason, loading for primary and secondary); every overlay component has an `Open` story whose `play` leaves it open. `play` functions:
    *   Button: Tab focuses, Enter and Space activate; with `disabledReason`, the button stays focusable, activation does nothing, and the reason is its accessible description;
    *   Select and Combobox: open with keyboard, type to filter, arrow to an option, Enter selects, Esc closes and returns focus; Combobox `multiple` adds and removes chips by keyboard, and the all option sets `"all"` and clears the chips;
    *   Checkbox: Space toggles; indeterminate renders as mixed;
    *   Dialog and ConfirmDialog: focus moves into the dialog, Tab stays inside, Esc closes a dismissible dialog, focus returns to the opener; ConfirmDialog shows `loading` while `onConfirm` is pending and keeps the dialog open with an error Notice when it rejects;
    *   Tooltip: opens on keyboard focus, closes on Esc;
    *   Menu: the trigger opens the menu from the keyboard, arrows move through items, Enter selects, Esc closes and returns focus; the icon-only trigger has its `aria-label`;
    *   TopBar: the avatar menu opens from the keyboard, arrows move through items, the Theme radio group changes value, Esc closes and returns focus;
    *   SideNav: the burger button toggles `aria-expanded` and the width; collapsed items expose their label as a tooltip; the alarm badge stays visible when collapsed; group headings become separators;
    *   SecretField and Notice: Copy calls a mocked `navigator.clipboard.writeText` with the value and announces "Copied";
    *   Tabs: arrow keys move between tabs; DataTable: Previous is disabled on the first page;
    *   StatusChip: with a fixed clock (`vi.setSystemTime("2026-12-13T10:46:00Z")`) and `lastSeen` four minutes earlier, Offline reads "Offline · 4 min ago" (§20.8).

##### 29. `packages/design-system/src/stories/*.stories.tsx` and `src/stories/fixtures/synthetic/people.ts` (Create)

*   **Type / Scope**: composition stories and their synthetic data (CLAUDE.md §5.2, one-line "synthetic" header).
*   **Proposed Changes**: `InviteFlow`, `UserTable` (default, empty, loading, error, paginated; each row's actions through Menu), `SuspendConfirmation`, `Shell` (expanded and collapsed) and `SiteForm`, as the Technical Plan describes; each has a `play` function that walks the flow by keyboard. The fixture holds 12 synthetic people across 2 synthetic sites, and the timezone list is read from `Intl.supportedValuesOf("timeZone")`.

##### 30. `packages/design-system/scripts/check-offline-assets.ts` (Create)

*   **Type / Scope**: CI check.
*   **Proposed Changes**: walks `storybook-static/assets/**` excluding the manager's chunks (files whose names start with `manager`, and `sb-manager/**`); fails on any CSS match of `url\(\s*["']?https?:` or `@import\s+(url\()?\s*["']?https?:`, and any JavaScript match of `https?://[^"'\s]+\.(woff2?|ttf|otf|css|svg)`, listing each offender with its file; also fails if the build has no Roboto file (a `woff2` whose name starts with `roboto-` but not `roboto-mono-`) or no Roboto Mono file (name starts with `roboto-mono-`).

##### 31. `packages/design-system/scripts/bundle-probe.ts` and `scripts/bundle-probe.tsx` (Create)

*   **Proposed Changes**: `bundle-probe-entry.tsx` imports every export of `src/index.ts` and renders each once; `bundle-probe.ts` builds it with Vite's `build()` API (plugins `@vitejs/plugin-react` and `@tailwindcss/vite`; entry `scripts/bundle-probe-entry.tsx`, which also imports `theme.css`; renamed from `bundle-probe.tsx` in phase 5, because TypeScript drops a `.tsx` file that shares its base name with a `.ts` file, so the entry was never typechecked or linted) into a temporary folder and prints the gzip size of the JavaScript and CSS, which goes into this design's build notes for F-02's bundle budget.

##### 32. `pnpm-lock.yaml` (Modify)

*   **Proposed Changes**: updated by `pnpm install` in phase 1, and again whenever a later phase changes dependencies, so CI's `--frozen-lockfile` install passes at every step.

##### 41. `.dockerignore` (Modify)

*   **Proposed Changes**: add `**/storybook-static` and `**/__screenshots__`, so local build output never enters an image's build context (`services/api/Dockerfile` copies the repository root).

#### Documents

##### 33. `docs/adr/0038-console-components-shadcn-tailwind.md` (Create) and `docs/adr/README.md` (Modify)

*   **Type / Scope**: ADR, status Accepted when this design is approved; decision log D-38.
*   **Proposed Changes**: Context (§20, the M1 component needs, the WAI-ARIA patterns they require); Decision (T1–T3, R1–R4, the per-role `hf-` theme naming, the scratch CSS file, the codemod and patches, `catalogMode: strict`, the reserved list in `tones.ts`, the two test runners); Options (this design's alternatives with their rejection reasons); Consequences (the cost table under R1; Tailwind replaces the `hf-` CSS class convention; `components.css` becomes reference only); Links: refines ADR-0007. Index row `0038 | D-38 | …`; the range text becomes D-01 to D-38, with D-31 to D-36 reserved for ADR-0031 to ADR-0036 and listed when their backlog items accept them.

##### 34. `CLAUDE.md` (Modify)

*   **Proposed Changes**:
    *   §4 layout: `design-system/  tokens (generated from docs), Tailwind theme on hf- names, shadcn/ui components on Base UI, Storybook`;
    *   §4 commands: the `pnpm test:e2e` comment becomes "Storybook stories in both themes with axe (Vitest browser mode, Playwright); console end-to-end tests (Playwright Test) join in F-02";
    *   §20.6 heading text: "Components (`packages/design-system`: shadcn/ui on Base UI, Tailwind utilities on `hf-` theme names)"; a sentence under it naming `src/reserved/tones.ts` as the only place for reserved colours and pointing to `docs/design-system/CONTRIBUTING.md`;
    *   §17: heading "D-01 … D-38", the intro sentence's reserved range (D-31 to D-36), and the D-38 row "Console components: shadcn/ui on Base UI, styled with Tailwind on per-role hf- token names; reserved colours only in tones.ts; Storybook with axe in both themes";
    *   the Tooling line in §4 (ADR-0025's list): add Stylelint next to ESLint and Prettier, and say Playwright runs the console's end-to-end tests while story tests run in Vitest browser mode with Playwright as its provider;
    *   §20.9's "Run axe checks in Playwright for both themes" and §21's "Playwright across key flows … with axe" become "axe runs on every story in both themes (Vitest browser mode, Playwright provider) and on the console's key flows (Playwright Test)";
    *   the reference list's line: "ADR-0001 … ADR-0038 (one per decision D-01 … D-38; ADR-0031 to ADR-0036 are reserved; ADR-0025 and ADR-0030 were written in F-00, ADR-0037 in F-03, ADR-0038 in F-01)".

##### 35. `docs/architecture/architecture-design.md` (Modify) and its claude.ai original (Update)

*   **Proposed Changes**: Table 24 gets D-38; the intro says "32 decisions" and names D-38 as decided in F-01; the same edits in the claude.ai original.

##### 36. `docs/design-system/README.md` and `docs/design-system/CONTRIBUTING.md` (Modify, Create), with the claude.ai original (Update)

*   **Proposed Changes**:
    *   README "Using this system": the package, its three CSS exports (`theme.css` for Tailwind builds; `tokens.css` and `fonts.css` as plain CSS), the per-role `hf-` Tailwind names with the namespace table, Storybook, and a pointer to CONTRIBUTING; the Files table adds CONTRIBUTING, marks `components.css` "reference styling for the key-screen HTML; not used by the package", and the guideline count becomes 30;
    *   CONTRIBUTING: the contract's seven points, the spacing mapping (`p-1` = `space-1` 4 px, `p-2` = `space-2`, `p-3` = `space-3`, `p-4` = `space-4`, `p-6` = `space-5` 24 px, `p-8` = `space-6`, `p-12` = `space-7` 48 px), the reserved list with the guideline line that sanctions each entry, and the `shadcn:prepare` → `shadcn:add` → `shadcn:codemod` → `shadcn:patch` → `pnpm format` steps, and the requirement to review the generated diff as third-party code.

##### 37. `docs/design-system/components/*.md` (Create 14, Modify 7) and the claude.ai original (Update)

*   **Proposed Changes**: new guidelines for Icon, TextInput, Select, Combobox, Checkbox, Menu, TopBar, Dialog, ConfirmDialog, Tooltip, Notice, EmptyState, SecretField and Tag, each in the existing format (purpose, rules, a props table, keyboard behaviour); Button, Field, DataTable, Tabs, SideNav, StatusChip and SeverityBadge gain a props table and their keyboard behaviour; `DataTable.md` changes "Dense, sortable lists" to "Dense lists; sorting arrives with the first list whose API sorts"; the new `Tooltip.md` records the disabled-button exception. Notice's guideline states the error treatment and cites Field as its precedent.

##### 38. `docs/backlog.md` (Modify)

*   **Proposed Changes**: F-01 moves to `approved` when this design is approved, to `building` when phase 1 starts and to `done` when the CI `node` job passes on `develop` with every phase's check met; F-02's acceptance criteria gain "the offline-asset check runs on the console build: no font, stylesheet or icon is loaded from outside the install (CUJ 5 of F-01)".

##### 39. `docs/designs/README.md` (Modify)

*   **Proposed Changes**: this design's index row is updated at each status change.

##### 40. `docs/designs/F-01-design-system.md` (Modify)

*   **Proposed Changes**: build notes added during the build: the measured bundle size from file 31, the first CI run's duration for the new steps, and the results of the one-off negative checks.

### Verification Plan

*   **Compilation/Build**: `pnpm typecheck`; `pnpm --filter @humanagi/design-system build-storybook`; `pnpm --filter @humanagi/design-system bundle:probe`, with its sizes recorded in the build notes.
*   **Unit Tests**: `pnpm test`, including contrast (both themes), the colour-coverage guard, `cn`, the codemod and the token sync script.
*   **Browser tests**: `pnpm test:e2e`: every story in both themes, with its `play` function and axe; a deliberately broken story fails it (checked once by hand, then removed; the result is noted in the PR).
*   **Static Analysis & Linting**: `pnpm lint` (ESLint with the Tailwind rules, Stylelint, Prettier); each probe in build phase 1 fails, then is removed; the results are noted in the PR.
*   **Documents**: `pnpm check:docs`, including the token copy (R2) and D-38 in CLAUDE.md §17, Table 24 and the ADR index.
*   **Offline assets**: `pnpm --filter @humanagi/design-system check:offline` on the Storybook build passes; with `fonts.css` replaced by a Google Fonts `@import` it fails (checked once by hand; the result is noted in the PR).
*   **Contrast negative check**: changing light `--text-muted` to `#9AA5B1` in the generated copy makes the contrast test fail, naming the pairs (checked once by hand, then restored; the result is noted in the PR).
*   **Human review**: the five composition stories, in both themes, reviewed by the human approver; the review is noted in the PR.
*   **CI**: the `node` job runs `pnpm test`, `pnpm test:e2e`, the Storybook build and the offline check, and passes on `develop`.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected:**
  - **Lint callees.** The Tailwind lint plugin keeps its default callees (`cn`, `cva`, `clsx`, `twMerge` and others), which is stricter than the `cn` and `cva` named in file 3. The config sets `entryPoint` and `variables` only.
  - **The theme.css override.** The Stylelint override for `theme.css` also allows `color-mix()`, which file 15's tints need. File 4's override should be read that way.
  - **A missing dependency.** `@vitejs/plugin-react` is a catalog entry and a design-system dev dependency, used by the bundle probe (file 31). The lists for files 2 and 3 should include it.
  - **Menu danger items** use `dangerMenuItem`, not `dangerAction`, as the phase 4 note and the reserved list say. The component table's row is stale.
  - **The StatusChip Offline story** sets `lastSeen` four minutes before render, as the phase 4 note says. File 28's fixed clock is stale.
- **Accepted (later designs):**
  - `theme.css` imports `base-ui.css`, and Storybook wraps stories in `CSPProvider` (F-02).
  - There is a `components` Vitest project and a `test:components` script, and the root `test:e2e` is wider (F-02).
  - `TopBar`'s `user.email` is `string | null` (F-04).

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`.

- **Fixed in code: reserved treatments the lint did not read.** Later items added five treatments to `src/reserved/tones.ts` whose names match neither the `…Class|…Classes|…ClassName|…Tone` pattern nor the fixed list: `batteryLevel`, `stopAction`, `kpiBadDelta`, `robotAlert` (F-10) and `mapMarkerErrorRing` (F-14a). Their class strings were not checked by `no-unknown-classes` or `no-restricted-classes`. They are now in the fixed `variables` list in `eslint.config.js`, beside F-01's seven. A new treatment still follows contract point 6 (a `…Tone` or `…Class` name), or is added to that list.

## Note (2027-01-02, F-18b)

F-18b built PoiProgress (not F-12 or F-23) and rewrote its guideline: nine neutral states with their words, no "robot is here now" ring until F-33, rows that open inline. A new component, PoiDiamond, has its own guideline. Both meet the contribution contract (stories in both themes with axe, `hf` classes only, no reserved colour, exported from `src/index.ts`).
