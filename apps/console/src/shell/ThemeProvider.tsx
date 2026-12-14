import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { readSettings, writeSettings, type Theme } from "./settings";

interface ThemeValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeValue | null>(null);

/**
 * The person's theme. `setTheme` writes `data-theme` on <html> and the stored
 * setting together, so the whole page switches at once (rule 23).
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setState] = useState<Theme>(() => readSettings().theme);
  const setTheme = useCallback((next: Theme) => {
    document.documentElement.dataset.theme = next;
    writeSettings({ theme: next });
    setState(next);
  }, []);
  const value = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);
  return <ThemeContext value={value}>{children}</ThemeContext>;
}

export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext);
  if (value === null) throw new Error("useTheme outside ThemeProvider");
  return value;
}
