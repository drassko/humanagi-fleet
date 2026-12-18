import { useEffect, useState } from "react";

/** The browser's clock, updated every `intervalMs`: lease timers and "Updated N s ago" (F-10). */
export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
