/**
 * React access to the user-state store. The provider is optional: without
 * one, components use the browser adapter.
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createBrowserUserStateStore, type UserStateStore } from "./store";

const UserStateContext = createContext<UserStateStore>(createBrowserUserStateStore());

export function UserStateProvider({ store, children }: { store: UserStateStore; children: ReactNode }) {
  return <UserStateContext.Provider value={store}>{children}</UserStateContext.Provider>;
}

export function useUserStateStore(): UserStateStore {
  return useContext(UserStateContext);
}

/** Which keys a store last refused to keep, and who wants to hear about it. */
interface SaveStatus {
  failed: Set<string>;
  listeners: Set<() => void>;
}
const saveStatuses = new WeakMap<UserStateStore, SaveStatus>();

function saveStatusOf(store: UserStateStore): SaveStatus {
  let status = saveStatuses.get(store);
  if (!status) {
    status = { failed: new Set(), listeners: new Set() };
    saveStatuses.set(store, status);
  }
  return status;
}

/** Note whether the latest write of `key` was kept. */
export function recordWrite(store: UserStateStore, key: string, kept: boolean): void {
  const status = saveStatusOf(store);
  if (kept ? !status.failed.delete(key) : status.failed.has(key)) return;
  if (!kept) status.failed.add(key);
  for (const listener of status.listeners) listener();
}

/**
 * True while the store is refusing to keep something (storage full or
 * blocked): what the user changes then is lost on reload, so say so.
 */
export function useSaveFailed(): boolean {
  const status = saveStatusOf(useUserStateStore());
  return useSyncExternalStore(
    (listener) => {
      status.listeners.add(listener);
      return () => status.listeners.delete(listener);
    },
    () => status.failed.size > 0,
    () => false,
  );
}

/**
 * State loaded from `key` through `decode`, written back whenever it changes,
 * and reloaded when another tab stores a different value: without that, each
 * tab would write its own stale copy over what the other one saved. `decode`
 * receives undefined for a missing or unreadable value and must return a safe
 * value for anything it does not recognise.
 */
export function usePersistentState<T>(key: string, decode: (raw: unknown) => T): [T, Dispatch<SetStateAction<T>>] {
  const store = useUserStateStore();
  const [value, setValue] = useState<T>(() => decode(store.read(key)));
  const latest = useRef({ value, decode });
  latest.current = { value, decode };
  /** The value taken from another tab: it is in storage already, so it is not written back. */
  const adopted = useRef<{ value: T } | null>(null);

  useEffect(() => {
    if (adopted.current && Object.is(adopted.current.value, value)) return;
    adopted.current = null;
    recordWrite(store, key, store.write(key, value) !== false);
  }, [store, key, value]);

  useEffect(() => store.onExternalChange?.((changed) => {
    if (changed !== null && changed !== key) return;
    const next = latest.current.decode(store.read(key));
    // The same content (this tab's own value, normalised by the other) changes nothing here.
    if (sameJson(next, latest.current.value)) return;
    adopted.current = { value: next };
    setValue(next);
  }), [store, key]);

  return [value, setValue];
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
