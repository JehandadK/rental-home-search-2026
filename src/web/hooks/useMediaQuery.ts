/**
 * Whether a CSS media query matches, following the window as it is resized or
 * rotated. False where the browser cannot say (tests, server rendering).
 */
import { useCallback, useSyncExternalStore } from "react";

const canMatch = () => typeof window !== "undefined" && typeof window.matchMedia === "function";

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((listener: () => void) => {
    if (!canMatch()) return () => {};
    const media = window.matchMedia(query);
    media.addEventListener?.("change", listener);
    // Some embedded browsers resize without raising the query's own event; the answer is re-read on resize too.
    window.addEventListener("resize", listener);
    return () => {
      media.removeEventListener?.("change", listener);
      window.removeEventListener("resize", listener);
    };
  }, [query]);
  return useSyncExternalStore(subscribe, () => canMatch() && window.matchMedia(query).matches, () => false);
}
