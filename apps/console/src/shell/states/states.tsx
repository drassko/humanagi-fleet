/**
 * The error and access states (F-02, Technical Plan §2). Full pages: No access,
 * Can't load, Signed out and the full-page Something went wrong. In the shell:
 * Not found, Start and the in-shell Something went wrong.
 */
import { Button, EmptyState, Notice, type ButtonProps } from "@humanagi/design-system";
import type { MeResponse, SignInRefusal } from "@humanagi/shared/access";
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
import { navigation, signInUrl, type Loaded } from "../api";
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

/** "Sign in" for the authority the tab was loaded with, and "Sign in to the platform" (F-04 §10). */
function signInActions(loaded: Loaded | null, primaryLabel = "Sign in"): ButtonProps[] {
  const actions: ButtonProps[] = [
    {
      children: primaryLabel,
      variant: "primary",
      onClick: () => navigation.assign(signInUrl({ loaded })),
    },
  ];
  if (loaded?.authority !== "platform") {
    actions.push({
      children: "Sign in to the platform",
      onClick: () => navigation.assign(signInUrl({ loaded, platform: true })),
    });
  }
  return actions;
}

/**
 * Signed out: after Sign out, and wherever `/v1/me` answers 401. It does not
 * redirect by itself, so a person with several idle tabs signs in once and
 * the other tabs reload (F-04 §10).
 */
export function SignedOutPage({ loaded }: { loaded: Loaded | null }) {
  return (
    <FullPageState icon={LogOut} title="You're signed out" actions={signInActions(loaded)}>
      <p className="text-body text-hf-primary">Sign in to continue.</p>
    </FullPageState>
  );
}

/** One sentence per refused sign-in (F-04 §2); no personal data comes in the URL. */
export const REFUSAL_TEXT: Record<SignInRefusal, string> = {
  login_expired: "The sign-in took too long, or another sign-in started in this browser.",
  login_error: "The sign-in was cancelled or could not be completed.",
  idp_unavailable: "The sign-in service could not be reached.",
  stale_authentication: "The sign-in did not ask for your password, so it was not accepted.",
  code_expired: "Your one-time code has expired. Ask your administrator for a new one.",
  step_up_failed: "The second factor was not completed.",
  step_up_mismatch: "The second step of the sign-in was completed with another account.",
  no_platform_access: "This account is not a platform administrator.",
  no_organization: "This account does not belong to an organization on HumanAGI Fleet.",
  ambiguous_organization:
    "This account belongs to more than one organization. Sign in again and choose one.",
  organization_mismatch: "This account does not belong to the organization of the link you used.",
  tenant_unavailable: "This organization is not available on HumanAGI Fleet.",
  no_membership:
    "You don't have access to this organization yet. Ask your administrator to add you.",
  invitation_expired:
    "Your invitation has expired. Ask the person who invited you to send a new one.",
};

/** `/no-access?reason=<code>`: a refused sign-in (F-04 §2, §10). */
export function SignInRefusedPage({
  reason,
  loaded,
  onSignOut,
}: {
  reason: SignInRefusal | null;
  loaded: Loaded | null;
  onSignOut: () => void;
}) {
  const again = reason === "idp_unavailable" ? "Try again" : "Sign in again";
  const [primary, platform] = signInActions(loaded, again);
  const actions: ButtonProps[] = [
    ...(primary === undefined ? [] : [primary]),
    { children: "Sign out", onClick: onSignOut },
    ...(reason === "no_organization" && platform !== undefined ? [platform] : []),
  ];
  return (
    <FullPageState icon={LockKeyhole} title="No access" actions={actions}>
      <p className="text-body text-hf-primary">
        {reason === null ? "The sign-in did not complete." : REFUSAL_TEXT[reason]}
      </p>
    </FullPageState>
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
