import { Notice } from "@humanagi/design-system";
import type { RouteValidity } from "@humanagi/shared/routes";
import { reasonText, timeText } from "./routes-api";

/**
 * A validity answer's banners (F-17a TP §7), on the version page and the
 * planner's route view: `needs_replan` with its reasons, or `valid` with the
 * note a speed change left.
 */
export function ValidityNotices({ validity }: { validity: RouteValidity | null }) {
  if (validity === null) return null;
  return (
    <>
      {validity.reasons.length > 0 ? (
        <Notice tone="info" title="Re-plan this route before it is dispatched">
          <ul>
            {validity.reasons.map((r, i) => (
              <li key={`${r.code}-${i}`}>{reasonText(r)}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {validity.notes.map((n) => (
        <Notice
          key="speed"
          tone="info"
          title={`Speed changed on ${n.hops.length} hop${n.hops.length === 1 ? "" : "s"}; travel time ${timeText(n.timeBefore)} → ${timeText(n.timeAfter)}`}
        />
      ))}
    </>
  );
}
