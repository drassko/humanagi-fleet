import { Button, Dialog, Notice, SecretField } from "@humanagi/design-system";
import type { IssuedToken } from "./robots-api";

/**
 * The enrollment token, shown once (F-07, Technical Plan §10; rule 15): it is
 * never stored by the console, and closing the dialog loses it.
 */
export function EnrollmentTokenDialog({
  robotName,
  issued,
  onClose,
}: {
  robotName: string;
  issued: IssuedToken;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Enrollment token for ${robotName}`}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <SecretField label="Enrollment token" value={issued.token} />
        <Notice tone="info" title="Give it to the robot's enrollment client">
          The token works once, for {robotName} only, until{" "}
          <span className="font-data">{issued.expiresAt.slice(0, 16).replace("T", " ")} UTC</span>.
          Paste it into the enrollment client on the robot. Closing this dialog loses the token;
          issue a new one if needed.
        </Notice>
      </div>
    </Dialog>
  );
}
