/**
 * What makes an overlay a modal for the keyboard and for assistive
 * technology: while it is open everything outside it is `inert` (not
 * focusable, not read out), Tab cycles inside it, and closing it returns the
 * focus to where it was.
 */
import { useEffect, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/** The elements Tab stops at inside `root`, in order. */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => !element.closest("[inert]"));
}

/** Make every sibling of `element` and of its ancestors inert; returns the undo. */
export function inertOutside(element: HTMLElement): () => void {
  const made: Element[] = [];
  for (let node: HTMLElement | null = element; node && node !== document.body; node = node.parentElement) {
    for (const sibling of node.parentElement?.children ?? []) {
      if (sibling === node || sibling.hasAttribute("inert") || sibling.tagName === "SCRIPT" || sibling.tagName === "STYLE") continue;
      sibling.setAttribute("inert", "");
      made.push(sibling);
    }
  }
  return () => made.forEach((sibling) => sibling.removeAttribute("inert"));
}

/**
 * Hold the focus inside `modal` (an element with tabIndex -1) while the
 * calling component is mounted.
 */
export function useModalFocus(modal: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = modal.current;
    if (!element) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const release = inertOutside(element);
    element.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const stops = focusableWithin(element);
      const first = stops[0];
      const last = stops[stops.length - 1];
      const active = document.activeElement;
      const outside = !(active instanceof Node) || !element.contains(active);
      if (!first || !last) {
        event.preventDefault();
        element.focus();
      } else if (event.shiftKey && (active === first || active === element || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      release();
      before?.focus?.();
    };
  }, [modal]);
}
