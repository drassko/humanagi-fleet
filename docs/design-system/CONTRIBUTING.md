# Contributing to the design system

What a new or changed component in `packages/design-system` needs before its backlog item is done (ADR-0038). The visual rules are in [README.md](README.md) and CLAUDE.md §20; this file is the working contract.

## The contract

1. **Built on a shadcn part or written here.** A part comes in through the steps below; a component with no shadcn part (StatusChip, SideNav, later AlarmRow and RobotCard) is written in `src/components/`. Only `hf-*` theme classes; spacing on the token steps.
2. **A guideline** in `docs/design-system/components/<Name>.md` and in the claude.ai original: purpose, rules, a props table, keyboard behaviour.
3. **Stories** for every variant and state. Interactive components have a `play` function that covers keyboard use; overlays (menus, dialogs, popups) have an `Open` story that leaves them open, so axe checks their markup. Both themes run in CI with axe (`pnpm test:e2e`).
4. **Every new colour pair** registered in `packages/design-system/test/contrast-pairs.ts`. The coverage guard fails when a colour class is used with no registered pair, and a pair below its minimum fails the build. There are no exemptions for failing pairs: change the treatment.
5. **Reserved colours** only through a `src/reserved/tones.ts` entry that cites the guideline line sanctioning it.
6. **Props** follow the `x` / `onXChange` convention (`value` / `onValueChange`, `open` / `onOpenChange`) and the names already in use (`variant`, `size`, `tone`, `disabledReason`, `loading`). No prop takes a colour. Only layout containers accept `className`, for layout only. A variable that holds class strings is named `…Class`, `…Classes`, `…ClassName` or `…Tone`, so lint reads it as classes.
7. **Exported** from `src/index.ts`.

Run before a PR: `pnpm test`, `pnpm test:e2e`, `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`.

## Spacing

Padding, margin, gap and `space-*` utilities use only these steps (lint rejects the others):

| Utility step | Token | Size |
| --- | --- | --- |
| `p-1` | `space-1` | 4 px |
| `p-2` | `space-2` | 8 px |
| `p-3` | `space-3` | 12 px |
| `p-4` | `space-4` | 16 px |
| `p-6` | `space-5` | 24 px |
| `p-8` | `space-6` | 32 px |
| `p-12` | `space-7` | 48 px |

Sizes and positions (`size-4`, `min-w-48`, `inset-x-3`) are dimensions, not spacing, and use Tailwind's numeric scale. Control heights use `h-control-sm`, `h-control-md`, `h-control-lg`. No arbitrary values in colour, spacing, type, radius or shadow utilities (`bg-[#fff]`, `p-[3px]`), no arbitrary variables except Base UI's positioning ones (`w-(--anchor-width)`), and no opacity modifiers on colours (`/50`).

## Reserved colours

Status and severity colours (rule 22) appear in TypeScript only in `src/reserved/tones.ts`. Each entry is sanctioned by a guideline line:

| Entry | Used by | Sanctioned by |
| --- | --- | --- |
| `statusTone[status]`: 14 % chip tint, icon colour; Offline hollow | StatusChip, StatusTimeline (state spans) | CLAUDE.md §20.4; [StatusChip.md](components/StatusChip.md), [StatusTimeline.md](components/StatusTimeline.md) |
| `severityTone[severity]`: outline badge; Critical filled | SeverityBadge | CLAUDE.md §20.4; [SeverityBadge.md](components/SeverityBadge.md) |
| `dangerAction`: `status-error` outline, 12 % hover tint | Button `danger` | CLAUDE.md §20.6; [Button.md](components/Button.md) |
| `dangerMenuItem`: `status-error` text on the menu highlight | Menu `danger` items | [Menu.md](components/Menu.md) |
| `fieldError`: text, control border and icon | Field and its controls | CLAUDE.md §20.6; [Field.md](components/Field.md) |
| `alarmBadge`: `sev-alarm` fill, `on-accent` count | SideNav | CLAUDE.md §20.5; [SideNav.md](components/SideNav.md) |
| `noticeError`: text and icon | Notice `error` | [Notice.md](components/Notice.md), with Field as the precedent |
| `batteryLevel[band]`: status-charging, status-paused or status-error fill | Telemetry battery | CLAUDE.md §20.6; [Telemetry.md](components/Telemetry.md) |
| `stopAction`: 2 px status-error border, 14 % tint, icon, hold fill | StopButton | CLAUDE.md §20.6; [StopButton.md](components/StopButton.md) |
| `kpiBadDelta`: sev-alarm text | KpiTile | CLAUDE.md §20.6; [KpiTile.md](components/KpiTile.md) |
| `robotAlert[tone]`: 12 % sev-critical or sev-warning tint, severity icon | RobotCard alert line | [RobotCard.md](components/RobotCard.md) (F-10) |
| `mapMarkerTone[status]`: the robot marker's `status-*` fill, as a `fill-hf-status-*` class the map view resolves to a colour | MapMarkers, live map (deck.gl), MapMarkerSwatch | CLAUDE.md §20.7; [MapMarkers.md](components/MapMarkers.md) (F-14a) |
| `mapZoneTone`: wall and no-go outline in `status-error`, speed zone `status-guiding` outline and 12 % tint, no-go fill `map-zone-nogo` | Map editor, live map (deck.gl), MapZoneSwatch | CLAUDE.md §20.7; [MapMarkers.md](components/MapMarkers.md) (F-15a) |

A new entry needs its guideline line first. The review question for that PR is whether the entry belongs.

## Adding a shadcn part

Run from the repository root, in this order:

```bash
pnpm --filter @humanagi/design-system shadcn:prepare            # creates the scratch CSS file the CLI writes into
pnpm --filter @humanagi/design-system shadcn:add <part> [...]   # the wrapper, never `npx shadcn add`
pnpm --filter @humanagi/design-system shadcn:codemod            # rewrites shadcn classes to hf- names, reports the rest
pnpm format                                                     # Prettier, before the patches
pnpm --filter @humanagi/design-system shadcn:patch              # applies scripts/shadcn-patches/*.patch
```

- The wrapper restores `pnpm-workspace.yaml`, `pnpm-lock.yaml` and the package's `package.json` after the CLI, keeps parts already in `src/components/ui/`, and lists any dependency the CLI wanted. Add a dependency only through the pnpm catalog, by hand.
- Read the codemod's report. A fix that several parts need becomes a codemod rule with a test; a one-off fix becomes a patch, cut against the formatted file.
- **Review the generated diff as third-party code**: the shadcn registry is not pinned, so the same command can bring different code later.
- The pipeline must reproduce `src/components/ui/` exactly: delete the parts, run the steps again, and `git diff` shows nothing.
- Run Prettier only from the repository root: run inside the package, it reformats the generated token copy.
