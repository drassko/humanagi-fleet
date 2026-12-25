/**
 * The history period (F-14b Technical Plan §5): a date and start time in the
 * site's time zone and a length, and Apply. The end is clamped to now; the
 * earliest date is 90 days back.
 */
import { Button, Field, Select } from "@humanagi/design-system";
import { HISTORY_MAX_AGE_MS } from "@humanagi/shared/history";
import { siteToUtc, utcToSite } from "./site-time";

export const LENGTHS_H = [1, 2, 4, 8, 12] as const;

export interface PeriodDraft {
  date: string;
  time: string;
  hours: number;
}

export interface PeriodPickerProps {
  draft: PeriodDraft;
  onDraftChange: (draft: PeriodDraft) => void;
  onApply: () => void;
  /** Why Apply cannot run now, e.g. "Choose at least one robot". */
  disabledReason?: string;
  now: number;
  timeZone: string;
}

/** The period a draft means, clamped to now; null when the date or time is not valid. */
export function periodOf(
  draft: PeriodDraft,
  now: number,
  timeZone: string,
): { from: number; to: number } | null {
  const from = siteToUtc(draft.date, draft.time, timeZone);
  if (from === null) return null;
  const to = Math.min(now, from + draft.hours * 3_600_000);
  return to > from ? { from, to } : null;
}

const inputClass =
  "h-control-md rounded-md border border-hf-control bg-hf-raised px-2 font-data text-data text-hf-primary";

export function PeriodPicker({
  draft,
  onDraftChange,
  onApply,
  disabledReason,
  now,
  timeZone,
}: PeriodPickerProps) {
  const earliest = utcToSite(now - HISTORY_MAX_AGE_MS, timeZone).date;
  const today = utcToSite(now, timeZone).date;
  return (
    <div className="flex flex-wrap items-end gap-4">
      <label className="flex flex-col gap-1 text-label uppercase text-hf-secondary">
        Date
        <input
          type="date"
          className={inputClass}
          value={draft.date}
          min={earliest}
          max={today}
          onChange={(e) => onDraftChange({ ...draft, date: e.currentTarget.value })}
        />
      </label>
      <label className="flex flex-col gap-1 text-label uppercase text-hf-secondary">
        Start (site time)
        <input
          type="time"
          className={inputClass}
          value={draft.time}
          onChange={(e) => onDraftChange({ ...draft, time: e.currentTarget.value })}
        />
      </label>
      <div className="w-32">
        <Field label="Length">
          <Select
            options={LENGTHS_H.map((h) => ({
              value: String(h),
              label: `${h} hour${h === 1 ? "" : "s"}`,
            }))}
            value={String(draft.hours)}
            onValueChange={(v) => onDraftChange({ ...draft, hours: Number(v) })}
          />
        </Field>
      </div>
      <Button
        variant="primary"
        onClick={onApply}
        {...(disabledReason !== undefined ? { disabledReason } : {})}
      >
        Apply
      </Button>
    </div>
  );
}
