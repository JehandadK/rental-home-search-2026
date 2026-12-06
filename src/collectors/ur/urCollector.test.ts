import { describe, expect, it } from "vitest";
import type { FormField } from "./urApi";
import { UrApiError, type UrApi } from "./urBrowser";
import { sweepUr, type UrSweepCheckpoint } from "./urCollector";
import { ESTATES, MARKERS, ROOMS, ROOM_DETAIL, SOKA } from "./urFixtures.contract";

const field = (params: readonly FormField[], name: string) => params.find((param) => param.name === name)?.value;

/** UR's API for one city, answering from the fixtures; records every call. */
function fakeApi(answers: { gone?: string[]; stillListed?: string[] } = {}): UrApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async call(endpoint, params) {
      calls.push(`${endpoint}${field(params, "id") ? `#${field(params, "id")}` : ""}`);
      if (endpoint === "bukken/search/map_marker/") return MARKERS;
      if (endpoint === "bukken/result/bukken_result/") return field(params, "pageIndex") === 0 ? ESTATES : null;
      if (endpoint === "bukken/detail/detail_bukken_room/") return field(params, "danchi") === "409" ? ROOMS : null;
      if (endpoint === "bukken/detail/detail_room/") {
        const id = field(params, "id");
        if (id === "000010701" || answers.stillListed?.includes(String(id))) return [{ ...ROOM_DETAIL[0], id }];
        return null;
      }
      throw new Error(`unexpected ${endpoint}`);
    },
  };
}

const options = (knownRoomIds: string[] = []) => ({
  cities: [SOKA], box: { south: 35.7, west: 139.6, north: 36, east: 140 }, knownRoomIds,
  now: () => "2026-10-09T05:00:00.000Z", pause: async () => undefined,
});

describe("UR sweep", () => {
  it("sees every estate of the city, vacant or not, and every vacant room", async () => {
    const api = fakeApi();
    const sweep = await sweepUr(api, options());
    expect(sweep.estates.map((estate) => [estate.code, estate.vacantRooms])).toEqual([["50_4090", 1], ["50_3880", 0]]);
    expect(sweep.rooms.map((room) => room.id)).toEqual(["ur-50_4090-000010701"]);
    expect(sweep.gone).toEqual([]);
    // No room list is asked for an estate without vacancies.
    expect(api.calls).toEqual(["bukken/search/map_marker/", "bukken/result/bukken_result/", "bukken/detail/detail_bukken_room/", "bukken/detail/detail_room/#000010701"]);
    expect(sweep.calls).toBe(4);
  });

  it("asks UR about held rooms it stopped listing, in swept estates only", async () => {
    const api = fakeApi({ stillListed: ["000020304"] });
    const sweep = await sweepUr(api, options(["ur-50_4090-000010701", "ur-50_4090-000030101", "ur-50_3880-000020304", "ur-50_1820-000010101"]));
    expect(sweep.gone).toEqual([{ id: "ur-50_4090-000030101", checkedAt: "2026-10-09T05:00:00.000Z", evidence: expect.stringContaining("no longer advertised") }]);
    expect(sweep.stillAnswering).toEqual(["ur-50_3880-000020304"]);
    // 50_1820 (川口芝園) was not swept, so it is not asked about.
    expect(api.calls.filter((call) => call.includes("detail_room"))).toHaveLength(3);
  });

  it("does not place an estate UR gives no coordinates for", async () => {
    const api = fakeApi();
    const original = api.call.bind(api);
    api.call = async (endpoint, params) => (endpoint === "bukken/search/map_marker/" ? MARKERS.slice(0, 1) : original(endpoint, params));
    const sweep = await sweepUr(api, options());
    expect(sweep.estates.map((estate) => estate.code)).toEqual(["50_4090"]);
    expect(sweep.unplaced).toEqual([{ code: "50_3880", name: "ハーモネスタワー松原" }]);
  });

  describe("a room call UR answers HTTP 500 for", () => {
    const failingRooms = (api: ReturnType<typeof fakeApi>, failures: number, status = 500) => {
      const original = api.call.bind(api);
      let left = failures;
      api.call = async (endpoint, params) => {
        if (endpoint === "bukken/detail/detail_room/" && left-- > 0) {
          api.calls.push(`${endpoint}!${status}`);
          throw new UrApiError(`UR API ${endpoint} failed: HTTP ${status} error`, status);
        }
        return original(endpoint, params);
      };
      return api;
    };

    it("is asked once more, and the sweep goes on when UR then answers", async () => {
      const api = failingRooms(fakeApi(), 1);
      const sweep = await sweepUr(api, options(["ur-50_4090-000030101"]));
      expect(sweep.rooms.map((room) => room.id)).toEqual(["ur-50_4090-000010701"]);
      expect(sweep.gone.map((room) => room.id)).toEqual(["ur-50_4090-000030101"]);
      expect(api.calls.slice(3, 5)).toEqual(["bukken/detail/detail_room/!500", "bukken/detail/detail_room/#000010701"]);
      // The repeated call is counted, so it is paced like any other.
      expect(sweep.calls).toBe(6);
    });

    it("fails the sweep on a second 500, or on any other failure, and records no room as gone", async () => {
      await expect(sweepUr(failingRooms(fakeApi(), 2), options())).rejects.toThrow("HTTP 500");
      const api = failingRooms(fakeApi(), 1, 403);
      await expect(sweepUr(api, options())).rejects.toThrow("HTTP 403");
      expect(api.calls.filter((call) => call.includes("detail_room"))).toEqual(["bukken/detail/detail_room/!403"]);
    });
  });

  describe("a municipality UR answers HTTP 500 for", () => {
    const failing = (api: ReturnType<typeof fakeApi>, code: string) => {
      const original = api.call.bind(api);
      api.call = async (endpoint, params) => {
        if (endpoint === "bukken/result/bukken_result/" && field(params, "skcs") === code) throw new UrApiError("UR API bukken/result/bukken_result/ failed: HTTP 500 error", 500);
        return original(endpoint, params);
      };
      return api;
    };
    const UNLISTED = { ...SOKA, label: "Kawajima-machi", code: "11346" };

    it("is retried once, then skipped and reported when it is optional; the other cities are still swept", async () => {
      const sweep = await sweepUr(failing(fakeApi(), "346"), { ...options(), cities: [{ ...UNLISTED, optional: true }, SOKA] });
      expect(sweep.skippedCities).toEqual(["11346"]);
      expect(sweep.estates.map((estate) => estate.code)).toEqual(["50_4090", "50_3880"]);
    });

    it("is read normally when UR's 500 does not repeat", async () => {
      const api = fakeApi();
      const original = api.call.bind(api);
      let failures = 0;
      api.call = async (endpoint, params) => {
        if (endpoint === "bukken/result/bukken_result/" && !failures++) throw new UrApiError("UR API failed: HTTP 500 error", 500);
        return original(endpoint, params);
      };
      const sweep = await sweepUr(api, { ...options(), cities: [{ ...SOKA, optional: true }] });
      expect(sweep.skippedCities).toEqual([]);
      expect(sweep.estates).toHaveLength(2);
    });

    it("fails the sweep when it is not optional, or the failure is not UR's 500", async () => {
      await expect(sweepUr(failing(fakeApi(), "346"), { ...options(), cities: [UNLISTED, SOKA] })).rejects.toThrow("HTTP 500");
      const api = fakeApi();
      const original = api.call.bind(api);
      api.call = async (endpoint, params) => {
        if (endpoint === "bukken/result/bukken_result/") throw new UrApiError("UR API failed: HTTP 403 error", 403);
        return original(endpoint, params);
      };
      await expect(sweepUr(api, { ...options(), cities: [{ ...UNLISTED, optional: true }] })).rejects.toThrow("HTTP 403");
    });
  });

  describe("a call UR gives no answer to (status 0)", () => {
    const dropping = (api: ReturnType<typeof fakeApi>, endpoint: string, failures: number, status = 0) => {
      const original = api.call.bind(api);
      let left = failures;
      api.call = async (name, params) => {
        if (name === endpoint && left-- > 0) { api.calls.push(`${name}!${status}`); throw new UrApiError(`UR API ${name} failed: HTTP ${status} error`, status); }
        return original(name, params);
      };
      return api;
    };

    it("is asked once more, whichever call it is", async () => {
      for (const endpoint of ["bukken/search/map_marker/", "bukken/result/bukken_result/", "bukken/detail/detail_bukken_room/", "bukken/detail/detail_room/"]) {
        const api = dropping(fakeApi(), endpoint, 1);
        const sweep = await sweepUr(api, options());
        expect(sweep.rooms.map((room) => room.id)).toEqual(["ur-50_4090-000010701"]);
        expect(api.calls.filter((call) => call.endsWith("!0"))).toEqual([`${endpoint}!0`]);
        expect(sweep.calls).toBe(5);
      }
    });

    it("fails the sweep when the second ask gets no answer either", async () => {
      await expect(sweepUr(dropping(fakeApi(), "bukken/result/bukken_result/", 2), options())).rejects.toThrow("HTTP 0");
    });

    it("asks map_marker once more after a 500, and never after a refusal", async () => {
      expect((await sweepUr(dropping(fakeApi(), "bukken/search/map_marker/", 1, 500), options())).estates).toHaveLength(2);
      const refused = dropping(fakeApi(), "bukken/search/map_marker/", 1, 403);
      await expect(sweepUr(refused, options())).rejects.toThrow("HTTP 403");
      expect(refused.calls).toEqual(["bukken/search/map_marker/!403"]);
    });
  });

  describe("a sweep that stops part-way", () => {
    const KAWAGUCHI = { ...SOKA, label: "Kawaguchi", code: "11203" };
    const cities = [SOKA, KAWAGUCHI];
    /** Fails every estate list of one city; the other city answers from the fixtures. */
    const failingCity = (api: ReturnType<typeof fakeApi>, skcs: string) => {
      const original = api.call.bind(api);
      api.call = async (endpoint, params) => {
        if (endpoint === "bukken/result/bukken_result/" && field(params, "skcs") === skcs) throw new UrApiError("UR API failed: HTTP 502 error", 502);
        return original(endpoint, params);
      };
      return api;
    };

    it("hands over what it read after each city, and resumes at the first city not read", async () => {
      const saved: UrSweepCheckpoint[] = [];
      const saveCheckpoint = async (checkpoint: UrSweepCheckpoint) => { saved.push(structuredClone(checkpoint)); };
      await expect(sweepUr(failingCity(fakeApi(), "203"), { ...options(["ur-50_4090-000030101"]), cities, saveCheckpoint })).rejects.toThrow("HTTP 502");
      // After the markers and after Soka; nothing for the city that failed.
      expect(saved.map((checkpoint) => checkpoint.cities.map((city) => city.code))).toEqual([[], ["11221"]]);
      expect(saved[1].calls).toBe(4);

      const api = fakeApi();
      const sweep = await sweepUr(api, { ...options(["ur-50_4090-000030101"]), cities, resume: saved[1], saveCheckpoint,
        now: () => "2026-10-09T05:20:00.000Z" });
      // Neither the markers nor Soka are asked for again; the held room is asked about once the sweep is whole.
      expect(api.calls).toEqual(["bukken/result/bukken_result/", "bukken/detail/detail_bukken_room/", "bukken/detail/detail_room/#000010701", "bukken/detail/detail_room/#000030101"]);
      expect(sweep.capturedAt).toBe("2026-10-09T05:00:00.000Z");
      expect(sweep.rooms.map((room) => room.id)).toEqual(["ur-50_4090-000010701", "ur-50_4090-000010701"]);
      expect(sweep.gone.map((room) => room.id)).toEqual(["ur-50_4090-000030101"]);
      expect(sweep.calls).toBe(8);
      expect(saved.at(-1)!.asked?.gone.map((room) => room.id)).toEqual(["ur-50_4090-000030101"]);

      // A sweep that was complete (its writes failed afterwards) asks UR nothing at all.
      const again = fakeApi();
      const replayed = await sweepUr(again, { ...options(["ur-50_4090-000030101"]), cities, resume: saved.at(-1) });
      expect(again.calls).toEqual([]);
      expect(replayed).toEqual(sweep);
    });

    it("ignores a checkpoint of other cities or another box", async () => {
      const saved: UrSweepCheckpoint[] = [];
      await sweepUr(fakeApi(), { ...options(), saveCheckpoint: async (checkpoint) => { saved.push(structuredClone(checkpoint)); } });
      const api = fakeApi();
      await sweepUr(api, { ...options(), cities, resume: saved.at(-1) });
      expect(api.calls[0]).toBe("bukken/search/map_marker/");
    });

    it("remembers an optional city UR failed for as skipped", async () => {
      const saved: UrSweepCheckpoint[] = [];
      const failing = fakeApi();
      const original = failing.call.bind(failing);
      failing.call = async (endpoint, params) => {
        if (endpoint === "bukken/result/bukken_result/" && field(params, "skcs") === "203") throw new UrApiError("UR API failed: HTTP 500 error", 500);
        return original(endpoint, params);
      };
      await sweepUr(failing, { ...options(), cities: [{ ...KAWAGUCHI, optional: true }, SOKA], saveCheckpoint: async (checkpoint) => { saved.push(structuredClone(checkpoint)); } });
      const api = fakeApi();
      const sweep = await sweepUr(api, { ...options(), cities: [{ ...KAWAGUCHI, optional: true }, SOKA], resume: saved.at(-1) });
      expect(sweep.skippedCities).toEqual(["11203"]);
      expect(api.calls).toEqual([]);
    });
  });
});
