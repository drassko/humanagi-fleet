/**
 * The error and access states (F-02, Technical Plan §2). Full pages: No access,
 * Can't load, Signed out and the full-page Something went wrong. In the shell:
 * Not found, Start and the in-shell Something went wrong.
 */
import { Button, EmptyState, Notice } from "@humanagi/design-system";
import type { MeResponse } from "@humanagi/shared/access";
import {
  CircleAlert,
  CloudOff,
  LayoutDashboard,
  LockKeyhole,
  LogOut,
  SearchX,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MeLoadError } from "../me";
import { FullPageState } from "./FullPageState";
import { PageHeading } from "./PageHeading";
import { nextDelay } from "./retry";

/** A full page load, so the console starts on whatever code is deployed now. */
export function reloadPage(path?: string): void {
  window.location.assign(path ?? window.location.href);
}

export function NoAccess({ me, onSignOut }: { me: MeResponse; onSignOut: () => void }) {
  return (
    <FullPageState
      icon={LockKeyhole}
      title="No access"
      actions={[{ children: "Sign out", variant: "primary", onClick: onSignOut }]}
    >
      <p className="text-body text-hf-secondary">
        Signed in as {me.person.name}
        {me.person.email === null ? "" : ` (${me.person.email})`}.
      </p>
      <p className="text-body text-hf-primary">
        You don&apos;t have access to HumanAGI Fleet yet. Ask your administrator to add you.
      </p>
    </FullPageState>
  );
}

/**
 * `/v1/me` failed. A transient failure (network, 502, 503, 504) retries every
 * 10 s by itself; any success does a full page load. The countdown sits outside
 * the Notice, whose own role="alert" announces each result.
 */
export function CantLoad({
  error,
  attempt,
  onSignOut,
}: {
  error: MeLoadError;
  attempt: () => Promise<void>;
  onSignOut: () => void;
}) {
  const [current, setCurrent] = useState(error);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [trying, setTrying] = useState(false);

  const tryNow = async () => {
    setTrying(true);
    try {
      await attempt();
      reloadPage();
    } catch (next) {
      setCurrent(
        next instanceof MeLoadError
          ? next
          : new MeLoadError({ title: "The console could not reach the server.", transient: true }),
      );
    } finally {
      setTrying(false);
    }
  };

  // The schedule restarts only on a new result; it calls the latest tryNow.
  const tryNowRef = useRef(tryNow);
  tryNowRef.current = tryNow;
  useEffect(() => {
    if (!current.transient || trying) {
      setSecondsLeft(null);
      return;
    }
    let left = Math.round(nextDelay() / 1000);
    setSecondsLeft(left);
    const timer = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        window.clearInterval(timer);
        void tryNowRef.current();
      } else {
        setSecondsLeft(left);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [current, trying]);

  return (
    <FullPageState
      icon={CloudOff}
      title="Can't load your account"
      actions={[
        {
          children: "Retry now",
          variant: "primary",
          loading: trying,
          onClick: () => void tryNow(),
        },
        { children: "Sign out", onClick: onSignOut },
      ]}
    >
      <Notice
        key={`${current.title}-${current.requestId ?? ""}-${String(current.status)}`}
        tone="error"
        title={current.title}
        {...(current.requestId === undefined ? {} : { requestId: current.requestId })}
      >
        {current.transient
          ? "The console will keep trying."
          : "Try again, or ask your administrator."}
      </Notice>
      {secondsLeft === null ? null : (
        <p className="text-small text-hf-muted">Retrying in {secondsLeft} s</p>
      )}
    </FullPageState>
  );
}

function requestIdOf(error: unknown): string | undefined {
  if (error instanceof MeLoadError) return error.requestId;
  if (typeof error === "object" && error !== null && "requestId" in error) {
    const value = error.requestId;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

/** True for the error a browser gives when a page's code (a route chunk) failed to load. */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(
    error.message,
  );
}

/** An error in the shell itself, `_app`, the root or a provider: drawn without the SideNav. */
export function SomethingWentWrongPage({ error }: { error: unknown }) {
  const requestId = requestIdOf(error);
  return (
    <FullPageState
      icon={CircleAlert}
      title="Something went wrong"
      actions={[
        { children: "Reload page", variant: "primary", onClick: () => reloadPage() },
        { children: "Go to the landing page", onClick: () => reloadPage("/") },
      ]}
    >
      <p className="text-body text-hf-primary">Something went wrong on this page.</p>
      {requestId === undefined ? null : (
        <Notice tone="error" title="Something went wrong" requestId={requestId} />
      )}
    </FullPageState>
  );
}

/** A page inside the shell: its heading, then its content. */
export function ShellPage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeading>{title}</PageHeading>
      {children}
    </div>
  );
}

/** An error in a feature page, drawn inside the shell so the SideNav stays. */
export function InShellError({ error }: { error: unknown }) {
  const chunk = isChunkLoadError(error);
  const requestId = requestIdOf(error);
  return (
    <ShellPage title="Something went wrong">
      <p className="text-body text-hf-primary">
        {chunk ? "This page was updated or couldn't load." : "Something went wrong on this page."}
      </p>
      {requestId === undefined ? null : (
        <Notice tone="error" title="Something went wrong" requestId={requestId} />
      )}
      <div className="flex flex-wrap gap-3">
        <PageButton primary onClick={() => reloadPage()}>
          Reload page
        </PageButton>
        <PageButton onClick={() => reloadPage("/")}>Go to the landing page</PageButton>
      </div>
    </ShellPage>
  );
}

function PageButton({
  children,
  onClick,
  primary = false,
}: {
  children: string;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    <Button variant={primary ? "primary" : "secondary"} onClick={onClick}>
      {children}
    </Button>
  );
}

function EmptyPage({
  title,
  icon,
  message,
  action,
}: {
  title: string;
  icon: LucideIcon;
  message: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <ShellPage title={title}>
      <EmptyState
        icon={icon}
        title={message}
        {...(action === undefined
          ? {}
          : { action: { children: action.label, onClick: action.onClick } })}
      />
    </ShellPage>
  );
}

export function NotFoundPage({ onGoToLanding }: { onGoToLanding: () => void }) {
  return (
    <EmptyPage
      title="Page not found"
      icon={SearchX}
      message="This page doesn't exist or isn't available to you."
      action={{ label: "Go to the landing page", onClick: onGoToLanding }}
    />
  );
}

export function StartPage() {
  return <EmptyPage title="Start" icon={LayoutDashboard} message="No pages are available yet." />;
}

export function SignedOutPage({ extra }: { extra?: ReactNode }) {
  return (
    <FullPageState
      icon={LogOut}
      title="You're signed out"
      actions={[{ children: "Sign in again", variant: "primary", onClick: () => reloadPage("/") }]}
      extra={extra}
    />
  );
}

/** While `/v1/me` loads: an empty canvas, and "Loading…" after 300 ms. */
export function LoadingPage() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShow(true), 300);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <main className="flex min-h-screen items-center justify-center bg-hf-canvas">
      {show ? <p className="text-body text-hf-secondary">Loading…</p> : null}
    </main>
  );
}
