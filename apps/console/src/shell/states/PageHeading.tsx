import { useEffect, useRef, type ReactNode } from "react";

/**
 * A page's <h1>. It takes focus when it appears, so a screen reader announces
 * the new page after a navigation or a change of state (F-02, Technical Plan §2).
 */
export function PageHeading({
  children,
  focus = true,
  display = false,
}: {
  children: ReactNode;
  focus?: boolean;
  /** The display style, once per page on the fleet overview and reports (CLAUDE.md §20.2). */
  display?: boolean;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className={`${display ? "text-display" : "text-h1"} text-hf-primary outline-none`}
    >
      {children}
    </h1>
  );
}
