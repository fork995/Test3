import { useCallback, useEffect, useRef, useState } from "react";
import { readDesktopTheme, saveDesktopTheme, type DesktopTheme } from "./preferences";
export { DESKTOP_THEME_KEY, type DesktopTheme } from "./preferences";

// Keep this match in sync with desktop.css, desktopSections.css and desktopTheme.css.
const DESKTOP_QUERY = "(min-width: 1024px)";
export interface DesktopAppearance {
  theme: DesktopTheme;
  selectTheme: (theme: DesktopTheme) => void;
  saveFailed: boolean;
}

export function useDesktopAppearance(): DesktopAppearance | undefined {
  const [query] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(DESKTOP_QUERY)
    : null);
  const [desktop, setDesktop] = useState(() => query?.matches ?? false);
  const storedThemeRead = useRef(desktop);
  const [theme, setTheme] = useState<DesktopTheme>(() => desktop ? readDesktopTheme() : "dark");
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    if (!query) return;
    const update = () => {
      if (query.matches && !storedThemeRead.current) {
        storedThemeRead.current = true;
        setTheme(readDesktopTheme());
      }
      setDesktop(query.matches);
    };
    query.addEventListener?.("change", update);
    update();
    return () => query.removeEventListener?.("change", update);
  }, [query]);

  const selectTheme = useCallback((next: DesktopTheme) => {
    if (!query?.matches) return;
    setTheme(next);
    setSaveFailed(!saveDesktopTheme(next));
  }, [query]);

  return desktop ? { theme, selectTheme, saveFailed } : undefined;
}
