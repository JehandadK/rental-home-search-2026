/**
 * The home under the pointer, in the map or the table. Crossing rows and dots
 * changes it many times a second, so it lives outside React state: only the
 * components that show it subscribe (two table rows, the map's hover layer),
 * and the dashboard above them is not re-rendered.
 */
import { useSyncExternalStore } from "react";

export interface HoverStore {
  get(): string | null;
  set(key: string | null): void;
  subscribe(listener: () => void): () => void;
}

export function createHoverStore(initial: string | null = null): HoverStore {
  let hovered = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => hovered,
    set(key) {
      if (key === hovered) return;
      hovered = key;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The hovered listing key; re-renders the caller on every change. */
export function useHovered(store: HoverStore): string | null {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Whether `key` is the hovered one; re-renders the caller only when that answer changes. */
export function useIsHovered(store: HoverStore, key: string): boolean {
  const isHovered = () => store.get() === key;
  return useSyncExternalStore(store.subscribe, isHovered, isHovered);
}
