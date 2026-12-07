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
 * tab would write its own stale copy over what the other one saved. The same
 * holds for a value stored before this hook's first effect ran. `decode`
 * receives undefined for a missing or unreadable value and must return a safe
 * value for anything it does not recognise.
 */
export function usePersistentState<T>(key: string, decode: (raw: unknown) => T): [T, Dispatch<SetStateAction<T>>] {
  const store = useUserStateStore();
  /** What storage held when this state was first read, to notice a write that lands before the first effect. */
  const readAtStart = useRef<string | undefined>(undefined);
  const [value, setValue] = useState<T>(() => {
    const raw = store.read(key);
    readAtStart.current = rawText(raw);
    return decode(raw);
  });
  const latest = useRef({ value, decode });
  latest.current = { value, decode };
  /** The value taken from storage after another writer changed it: it is there already, so it is not written back. */
  const adopted = useRef<{ value: T } | null>(null);
  const firstWrite = useRef(true);

  useEffect(() => {
    if (firstWrite.current) {
      firstWrite.current = false;
      // Another writer of the store (another tab, code beside this hook) may have stored a newer
      // value between the first render and this effect, before the listener below existed. Writing
      // ours would put the older value back over it, so take theirs instead.
      const raw = store.read(key);
      if (rawText(raw) !== readAtStart.current) {
        const next = latest.current.decode(raw);
        if (!sameJson(next, value)) {
          adopted.current = { value: next };
          setValue(next);
          return;
        }
      }
    }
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

function rawText(raw: unknown): string | undefined {
  try {
    return JSON.stringify(raw);
  } catch {
    return undefined;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
