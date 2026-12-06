// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { listingKey } from "../../domain/listingKey";
import type { EnrichedListing } from "../../domain/types";
import { createMemoryUserStateStore, USER_STATE_KEYS } from "../userState/store";
import { UserStateProvider } from "../userState/UserStateContext";
import { useListings } from "./useListings";

afterEach(cleanup);

const custom = (over: Partial<EnrichedListing>): EnrichedListing => ({
  name: "Maison Soka",
  address: "埼玉県草加市1-1",
  city: "Soka",
  rent: 90_000,
  layout: "2LDK",
  sizeM2: 55,
  builtYear: 2012,
  stationWalkMin: 7,
  url: null,
  source: "manual",
  geocoded: true,
  lat: 35.83,
  lon: 139.8,
  ...over,
});

describe("useListings", () => {
  it("removes only the custom listing asked for, not every one with its name", () => {
    const store = createMemoryUserStateStore();
    const wrapper = ({ children }: { children: ReactNode }) => <UserStateProvider store={store}>{children}</UserStateProvider>;
    const { result } = renderHook(() => useListings([]), { wrapper });
    const second = custom({ rent: 120_000, layout: "3LDK", sizeM2: 70 });
    act(() => {
      result.current.addListing(custom({}));
      result.current.addListing(second);
    });
    expect(result.current.custom).toHaveLength(2);

    act(() => result.current.removeListing(listingKey(second)));
    expect(result.current.custom.map((listing) => listing.rent)).toEqual([90_000]);
    expect(store.read(USER_STATE_KEYS.customListings)).toHaveLength(1);

    act(() => result.current.removeListing("no such key"));
    expect(result.current.custom).toHaveLength(1);
  });
});
