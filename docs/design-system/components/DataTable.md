# DataTable

Dense lists: robots, missions, captures, sensor units, users. Sorting arrives with the first list whose API sorts; F-01's table does not sort, because lists sort on the server.

- Header in `label` style; body `small` (13px); numbers, IDs and timestamps right-aligned in `data` style.
- Row hover `bg-raised`; selected row `accent-soft`. Status columns use StatusChip or SeverityBadge, never coloured text.
- Every map layer has a table twin (robots, POIs, alarms) for accessibility and export.

- Loading shows five placeholder rows and sets `aria-busy`; an error replaces the table with a **Notice**; no rows shows an **EmptyState**.
- Pagination is cursor-based: Previous and Next only, never page numbers. A button with nowhere to go is disabled with its reason ("This is the first page").

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `columns` | `Column<T>[]` | `key`, `header` (sentence case), `cell(row)`, `align` (`start` or `end`), `mono` (data style), `width` |
| `rows` | `T[]` | |
| `getRowId` | `(row: T) => string` | Stable row key |
| `loading` | `boolean` | Five placeholder rows, `aria-busy` |
| `error` | `{ title, detail?, requestId? }` | Renders an error Notice instead of the table |
| `empty` | `EmptyStateProps` | Shown when `rows` is empty |
| `pagination` | `{ hasPrevious, hasNext, onPrevious, onNext }` | Cursor pagination |
| `className` | `string` | Layout only |

## Keyboard

Rows are not focusable; Tab moves through the links and buttons inside cells, then Previous and Next.
