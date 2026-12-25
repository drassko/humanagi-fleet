# StatusTimeline

One robot's history on a time axis (F-14b): lanes of spans and a row of marks, each a button that moves the moment there.

- Lanes are labelled in the label style: "State", "Position". Spans sit on `bg-raised`, positioned by time.
- A state span uses StatusChip's treatment for its status (the 14 % tint; Offline hollow) and always carries the status word in its label: "Navigating 10:02–10:14". Status colour is never the only signal (rule 22).
- Spans that are not states (stops, "No position recorded", "Not localized", "State unknown", "At another site") are neutral: `bg-surface` with a `border-control` edge, dashed for gaps. They never use a status or severity colour.
- Marks (events, commands, re-maps) show their Lucide icon in `text-secondary`. Marks closer than one pixel draw as one with a count: "12 entries from Waypoint reported 10:41".
- The moment is a 2px `accent` line across the lanes.
- The time axis shows ticks in `text-muted`, in the data style; a tick where the UTC offset changes is in `text-primary` and says so: "07:00 · UTC+1 → UTC+0".
- `data-ready` is set when the caller says the lanes have drawn (for measurements).

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | The group's accessible name, e.g. the robot's name |
| `from`, `to` | `number` | The period, in ms since the epoch |
| `lanes` | `TimelineLane[]` | `{ id, label, spans: TimelineSpan[] }`; a span is `{ id, from, to, label, status?, pattern? }` |
| `marks` | `TimelineMark[]` | `{ id, at, label, icon }` |
| `ticks` | `TimelineTick[]` | `{ at, label, offsetChange? }` |
| `moment` | `number` | Optional: where the slider points |
| `onSelect` | `(entry) => void` | A span or mark was chosen |
| `ready` | `boolean` | Sets `data-ready` |

## Keyboard

Every span and mark is a button with its label. Tab enters the timeline; Arrow Left and Arrow Right move between entries in time order; Enter or Space selects one.
