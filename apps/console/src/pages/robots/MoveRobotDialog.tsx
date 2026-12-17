import { Button, Dialog, Field, Notice, Select } from "@humanagi/design-system";
import { useState } from "react";
import { ApiError, type Site } from "../people-api";
import { robotRefusalText } from "./robots-api";

/** Move a robot to another site the person manages (F-07); it keeps its certificate. */
export function MoveRobotDialog({
  robotName,
  sites,
  onClose,
  onMove,
}: {
  robotName: string;
  /** The destinations: sites where the person may manage robots, without the current one. */
  sites: Site[];
  onClose: () => void;
  onMove: (toSiteId: string) => Promise<void>;
}) {
  const [to, setTo] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const move = async () => {
    if (to === null) return;
    setSaving(true);
    setFailure(null);
    try {
      await onMove(to);
      onClose();
    } catch (err) {
      setFailure(err);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      dismissible={!saving}
      title={`Move ${robotName}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={saving}
            {...(to === null ? { disabledReason: "Choose a site first." } : {})}
            onClick={() => void move()}
          >
            {`Move ${robotName}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {failure === null ? null : (
          <Notice
            tone="error"
            title="Robot not moved"
            {...(failure instanceof ApiError && failure.requestId !== undefined
              ? { requestId: failure.requestId }
              : {})}
          >
            {robotRefusalText(failure)}
          </Notice>
        )}
        <Field
          label="To site"
          help="The robot keeps its certificate: it names the tenant and the robot, not the site."
        >
          <Select
            options={sites.map((s) => ({ value: s.id, label: s.name }))}
            value={to}
            onValueChange={setTo}
            placeholder="Choose a site"
          />
        </Field>
      </div>
    </Dialog>
  );
}
