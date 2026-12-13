import { CircleAlert, Info } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { noticeError } from "../reserved/tones";
import { CopyButton } from "./CopyButton";
import { Icon } from "./Icon";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";

export interface NoticeProps {
  /** `info` is neutral; `error` takes the Field error treatment (Notice.md, R3). */
  tone: "info" | "error";
  /** Object first, then what happened: "Invitation not sent". */
  title: string;
  /** What to do next, in one or two sentences. */
  children?: ReactNode;
  /** The API's request ID, shown in data style with a Copy button for support. */
  requestId?: string;
  /** Layout only (margins, width). */
  className?: string;
}

/** A message inside a page, panel or dialog: an API error or a form-level error. Not for alarms. */
export function Notice({ tone, title, children, requestId, className }: NoticeProps) {
  const error = tone === "error";
  return (
    <Alert
      role={error ? "alert" : "status"}
      className={cn("rounded-lg border-hf-subtle bg-hf-surface px-4 py-3", className)}
    >
      <span className={error ? noticeError.iconClass : "text-hf-secondary"}>
        <Icon icon={error ? CircleAlert : Info} />
      </span>
      <AlertTitle
        className={cn("text-body-strong", error ? noticeError.textClass : "text-hf-primary")}
      >
        {title}
      </AlertTitle>
      {children === undefined && requestId === undefined ? null : (
        <AlertDescription className="flex flex-col gap-2 text-hf-secondary">
          {children}
          {requestId === undefined ? null : (
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-small text-hf-secondary">Request ID</span>
              <span className="font-data text-data text-hf-primary">{requestId}</span>
              <CopyButton text={requestId} size="sm" />
            </span>
          )}
        </AlertDescription>
      )}
    </Alert>
  );
}
