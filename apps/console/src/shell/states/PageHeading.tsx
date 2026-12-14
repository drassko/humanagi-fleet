import { useEffect, useRef, type ReactNode } from "react";

/**
 * A page's <h1>. It takes focus when it appears, so a screen reader announces
 * the new page after a navigation or a change of state (F-02, Technical Plan §2).
 */
export function PageHeading({ children, focus = true }: { children: ReactNode; focus?: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <h1 ref={ref} tabIndex={-1} className="text-h1 text-hf-primary outline-none">
      {children}
    </h1>
  );
}
