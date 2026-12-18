/**
 * The reset confirmation in the error panel (F-10, Technical Plan §6; rule 7).
 * The checkbox is bound to the error on screen: it is cleared when the
 * error_id changes, when the robot goes offline, and when it reconnects
 * (connectedAt changes). The reset names that error as its revision, so a
 * robot now holding another error refuses it. api records the confirming
 * person and copies the error's reason and time into the audit entry.
 */
import { Button, Checkbox } from "@humanagi/design-system";
import { useEffect, useState } from "react";
import type { CommandSender } from "./CommandBar";

export function ResetConfirmation({
  robotName,
  errorId,
  connectedAt,
  online,
  sender,
  runId,
}: {
  robotName: string;
  errorId: string;
  connectedAt: string | null;
  online: boolean;
  sender: CommandSender;
  runId: string | null;
}) {
  // The error and connection the box was ticked for; ticking another clears it.
  const key = online ? `${errorId}|${connectedAt ?? ""}` : null;
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  useEffect(() => {
    if (key === null) setConfirmedFor(null);
  }, [key]);
  const confirmed = key !== null && confirmedFor === key;
  const reason = !online
    ? "Robot offline"
    : confirmed
      ? undefined
      : "Confirm the area is safe first";
  return (
    <div className="flex flex-col gap-3 rounded-md border border-hf-control p-3">
      <label className="flex items-center gap-2 text-body">
        <Checkbox
          checked={confirmed}
          onCheckedChange={(checked) => setConfirmedFor(checked && key !== null ? key : null)}
        />
        I confirm the area around {robotName} is safe
      </label>
      <div className="self-start">
        <Button
          variant="primary"
          loading={sender.sending.reset === true}
          {...(reason === undefined ? {} : { disabledReason: reason })}
          onClick={() => {
            setConfirmedFor(null);
            void sender.send("reset", { runId, errorId }, { reset: { areaConfirmedSafe: true } });
          }}
        >
          Reset {robotName}
        </Button>
      </div>
    </div>
  );
}
