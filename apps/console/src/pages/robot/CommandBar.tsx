/**
 * Screen 02's command bar (F-10, Technical Plan §5): End mission (labelled
 * from the robot's declared effect), Reset, and Stop at the end. Each verb's
 * outcome is the server's (the latest command of the verb, the same for every
 * viewer); the sending tab adds a banner for results only it has (503, 429, a
 * network error). Retry repeats the same command ID; "Send a new stop" makes a
 * new one, after a confirm step (rule 3).
 */
import { Button, ConfirmDialog, Notice, STOP_HINT, StopButton } from "@humanagi/design-system";
import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useState, type ReactNode } from "react";
import { robotStateKey } from "../../shell/LiveProvider";
import { clockTime, errorReasonText } from "../fleet/view";
import { revisionOf, TTL_MS, type GateInput, type OfferedVerb, type VerbGate } from "./command-bar";
import { failureOf, sendFailureText, serverOutcome, type SendFailure } from "./outcome";
import { robotApi, type CommandRequest, type RobotState } from "./robot-api";

interface Banner {
  failure: SendFailure;
  request: CommandRequest;
}

/** Sends the verbs and keeps this tab's banners, one per verb. */
export function useSendCommand(siteId: string, robotId: string) {
  const queryClient = useQueryClient();
  const [banners, setBanners] = useState<Partial<Record<OfferedVerb, Banner>>>({});
  const [sending, setSending] = useState<Partial<Record<OfferedVerb, boolean>>>({});

  const post = async (request: CommandRequest) => {
    const verb = request.verb;
    setSending((s) => ({ ...s, [verb]: true }));
    try {
      await robotApi.command(siteId, robotId, request);
      setBanners((b) => ({ ...b, [verb]: undefined }));
    } catch (err) {
      setBanners((b) => ({ ...b, [verb]: { failure: failureOf(err), request } }));
    } finally {
      setSending((s) => ({ ...s, [verb]: false }));
      await queryClient.invalidateQueries({ queryKey: robotStateKey(robotId) });
    }
  };

  return {
    banners,
    sending,
    /** A new command with a new ID. */
    send: (
      verb: OfferedVerb,
      revisions: Pick<GateInput, "runId" | "errorId">,
      extra: Pick<CommandRequest, "stopRequest" | "reset"> = {},
    ) => {
      const revision = revisionOf(verb, revisions);
      return post({
        commandId: crypto.randomUUID(),
        verb,
        ttlMs: TTL_MS[verb],
        ...(revision === undefined ? {} : { revision }),
        ...extra,
      });
    },
    /** The same command again, with the same ID: a repeat answers with the stored command. */
    retry: (verb: OfferedVerb) => {
      const banner = banners[verb];
      return banner === undefined ? Promise.resolve() : post(banner.request);
    },
  };
}

export type CommandSender = ReturnType<typeof useSendCommand>;

/** The command ID, for triage against the logs and the audit trail, with a Copy button. */
function CommandId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="inline-flex items-center gap-2 text-hf-muted">
      <span className="font-data text-data">{id}</span>
      <Button
        size="sm"
        variant="ghost"
        icon={Copy}
        onClick={() =>
          void navigator.clipboard.writeText(id).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? "Copied" : "Copy command ID"}
      </Button>
    </span>
  );
}

/** One verb's outcome: this tab's banner, else the server's latest command of the verb. */
export function VerbOutcome({
  verb,
  state,
  robotName,
  online,
  sender,
  onSendNewStop,
}: {
  verb: OfferedVerb;
  state: RobotState | undefined;
  robotName: string;
  online: boolean;
  sender: CommandSender;
  onSendNewStop: () => void;
}): ReactNode {
  const banner = sender.banners[verb];
  if (banner !== undefined) {
    const { title, retry } = sendFailureText(verb, banner.failure);
    return (
      <div className="flex flex-col gap-2" role="status">
        <Notice tone="error" title={title}>
          {verb === "stop_request" && banner.failure === "not-sent" ? STOP_HINT : null}
        </Notice>
        <div className="flex flex-wrap items-center gap-2">
          {retry ? (
            <Button size="sm" onClick={() => void sender.retry(verb)}>
              Retry
            </Button>
          ) : null}
          <CommandId id={banner.request.commandId} />
        </div>
      </div>
    );
  }
  const latest =
    verb === "stop_request"
      ? state?.latestCommands.stopRequest
      : verb === "end_mission"
        ? state?.latestCommands.endMission
        : state?.latestCommands.reset;
  if (latest === null || latest === undefined) return null;
  const outcome = serverOutcome(verb, latest, robotName, {
    online,
    errorReasonText: errorReasonText(state?.errorReason ?? null),
    time: clockTime,
  });
  return (
    <div className="flex flex-col gap-1" role="status">
      <span className="text-small text-hf-primary">{outcome.text}</span>
      <div className="flex flex-wrap items-center gap-2">
        {outcome.sendNewStop === true ? (
          <Button size="sm" onClick={onSendNewStop}>
            Send a new stop
          </Button>
        ) : null}
        <CommandId id={latest.commandId} />
      </div>
    </div>
  );
}

/** The confirm step before a new stop from a prompt or an expired stop (rule 3). */
export function NewStopDialog({
  open,
  onOpenChange,
  robotName,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  robotName: string;
  onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Send a new stop request to ${robotName}?`}
      consequence={STOP_HINT}
      confirmLabel={`Stop ${robotName}`}
      tone="danger"
      onConfirm={onConfirm}
    />
  );
}

export function CommandBar({
  verbs,
  robotName,
  state,
  gate,
  online,
  stopEffect,
  sender,
  onReset,
}: {
  verbs: VerbGate[];
  robotName: string;
  state: RobotState | undefined;
  gate: Pick<GateInput, "runId" | "errorId">;
  online: boolean;
  stopEffect: string | undefined;
  sender: CommandSender;
  /** Reset opens the confirmation in the error panel (Technical Plan §6). */
  onReset: () => void;
}) {
  const [newStop, setNewStop] = useState(false);
  const sendStop = () =>
    void sender.send("stop_request", gate, { stopRequest: { reason: "Operator request" } });
  const outcome = (verb: OfferedVerb) => (
    <VerbOutcome
      verb={verb}
      state={state}
      robotName={robotName}
      online={online}
      sender={sender}
      onSendNewStop={() => setNewStop(true)}
    />
  );
  const others = verbs.filter((v) => v.verb !== "stop_request");
  return (
    <section aria-label="Commands" className="flex flex-wrap items-start gap-6">
      {others.map((v) => (
        <div key={v.verb} className="flex flex-col gap-2">
          <Button
            size="lg"
            loading={sender.sending[v.verb] === true}
            {...(v.disabledReason === undefined ? {} : { disabledReason: v.disabledReason })}
            onClick={() => (v.verb === "reset" ? onReset() : void sender.send(v.verb, gate))}
          >
            {v.verb === "reset" ? `${v.label} ${robotName}` : v.label}
          </Button>
          {outcome(v.verb)}
        </div>
      ))}
      {verbs.some((v) => v.verb === "stop_request") ? (
        // Placed apart, at the end of the bar (StopButton.md).
        <div className="ms-auto">
          <StopButton
            robotName={robotName}
            onStop={sendStop}
            {...(stopEffect === undefined ? {} : { effectLine: stopEffect })}
            outcome={outcome("stop_request")}
          />
        </div>
      ) : null}
      <NewStopDialog
        open={newStop}
        onOpenChange={setNewStop}
        robotName={robotName}
        onConfirm={() => {
          setNewStop(false);
          sendStop();
        }}
      />
    </section>
  );
}
