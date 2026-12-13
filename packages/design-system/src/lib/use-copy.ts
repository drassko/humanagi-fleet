import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Copies text to the clipboard and reports "Copied" for two seconds. The text
 * is passed per call and never stored here (SecretField keeps its value only in
 * props, F-01 Risks).
 */
export function useCopy(onCopy?: () => void): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(
    (text: string) => {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        onCopy?.();
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 2000);
      });
    },
    [onCopy],
  );
  return { copied, copy };
}
