/**
 * Geocode every address the cache does not hold, once per distinct address.
 *
 * A geocoder error (HTTP failure, timeout) is not an answer about the address:
 * it is never cached, and the addresses it hit are asked once more after the
 * first pass. Those that fail twice are returned, left for the next enrich.
 */
import type { GeocodeOutcome } from "../../integrations/geocode";
import { addressKey, cachedGeocode, type GeocodeCache } from "./geocodeCache";

export interface GeocodeAddressesDependencies {
  geocode(address: string): Promise<GeocodeOutcome | null>;
  sleep(ms: number): Promise<void>;
  /** Persist the cache; called after each new answer so an interrupted run keeps them. */
  save(cache: GeocodeCache): Promise<void>;
  now?(): string;
  /** Pause between requests, and before the second pass. */
  delayMs?: number;
  retryDelayMs?: number;
}

export interface GeocodeAddressesReport {
  /** Distinct addresses asked of the geocoder. */
  queried: number;
  /** Addresses whose first request failed and second succeeded. */
  recovered: number;
  /** Addresses (as given) still unanswered after the second request. */
  failed: string[];
}

export async function geocodeAddresses(addresses: readonly string[], cache: GeocodeCache, dependencies: GeocodeAddressesDependencies): Promise<GeocodeAddressesReport> {
  const now = dependencies.now ?? (() => new Date().toISOString());
  const delayMs = dependencies.delayMs ?? 300;
  const ask = async (address: string): Promise<boolean> => {
    try {
      cache[addressKey(address)] = { value: await dependencies.geocode(address), checkedAt: now() };
      await dependencies.save(cache);
      return true;
    } catch { return false; }
    finally { await dependencies.sleep(delayMs); }
  };

  const pending = new Map<string, string>();
  for (const address of addresses) if (!cachedGeocode(cache, address) && !pending.has(addressKey(address))) pending.set(addressKey(address), address);
  const firstFailures: string[] = [];
  for (const address of pending.values()) if (!(await ask(address))) firstFailures.push(address);

  const failed: string[] = [];
  if (firstFailures.length) {
    await dependencies.sleep(dependencies.retryDelayMs ?? 5_000);
    for (const address of firstFailures) if (!(await ask(address))) failed.push(address);
  }
  return { queried: pending.size, recovered: firstFailures.length - failed.length, failed };
}
