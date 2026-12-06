/**
 * One sweep of UR's vacancies for the target cities.
 *
 * UR is the only landlord of its estates and its city list is the whole
 * estate set, so a sweep sees every estate of a city (with or without
 * vacancies) and every room it advertises. Per city:
 *   1. `bukken_result`        every estate and its vacant-room count;
 *   2. `detail_bukken_room`   the rooms of each estate with vacancies;
 *   3. `detail_room`          each room in full (lease, features, photos).
 * Once per sweep, `map_marker` gives every estate's coordinates. Rooms we
 * hold from earlier sweeps that UR no longer lists are looked up one by one:
 * `detail_room` answering null is UR's own "no longer advertised" (the
 * room page then redirects to the estate), recorded as positive evidence.
 *
 * A sweep is hundreds of paced calls, so what it has read is handed to
 * `saveCheckpoint` after each city; a later sweep given that as `resume`
 * starts at the first city not yet read and keeps the first sweep's time.
 */
import type { UrEstateObservation } from "../../domain/ur";
import type { RawListing } from "../../domain/types";
import { estateListParams, estateObservation, markerParams, parseEstateRows, parseMarkers, parseRoomDetail, parseRoomRows,
  roomDetailParams, roomListParams, roomListing, type UrCityQuery, type UrEstateRow, type UrMarker, type UrRoomRow } from "./urApi";
import { UrApiError, type UrApi } from "./urBrowser";

export const ESTATE_PAGE_SIZE = 30;
/** UR returns 5 rooms per page of `detail_bukken_room`. */
const ROOMS_PER_PAGE = 5;
const MAX_PAGES = 20;

export interface UrSweepOptions {
  cities: readonly UrCityQuery[];
  /** Box covering the cities, for `map_marker`. */
  box: { south: number; west: number; north: number; east: number };
  /** UR rooms already held (listing ids `ur-{code}-{jkss}`), checked when UR no longer lists them. */
  knownRoomIds: readonly string[];
  /** What an interrupted sweep of the same cities and box had read; its cities are not asked for again. */
  resume?: UrSweepCheckpoint;
  /** Called after the estate coordinates, after each city, and after the held rooms were asked about. */
  saveCheckpoint?(checkpoint: UrSweepCheckpoint): Promise<void>;
  now(): string;
  /** Pause between calls; UR's own pages call the API a few times per view. */
  pause(): Promise<void>;
  log?(line: string): void;
}

export interface UrRoomGone { id: string; checkedAt: string; evidence: string }

export interface UrSweep {
  capturedAt: string;
  /** Every room UR advertises in the swept cities, any layout. */
  rooms: RawListing[];
  estates: UrEstateObservation[];
  /** Estates without coordinates from `map_marker` (outside the box): not placed on the map. */
  unplaced: { code: string; name: string }[];
  /** Earlier rooms UR now answers "not found" for. */
  gone: UrRoomGone[];
  /** Earlier rooms UR stopped listing but still answers for (e.g. 申込受付中): left alone. */
  stillAnswering: string[];
  /** Optional cities (JIS codes) UR failed to answer for, twice: not swept, so nothing is concluded about them. */
  skippedCities: string[];
  calls: number;
}

/** One city of a sweep, as read: enough to rebuild the sweep without asking UR for it again. */
export interface UrCityCheckpoint {
  code: string;
  /** UR failed to answer for this optional city; nothing was read. */
  skipped?: true;
  estateRows: UrEstateRow[];
  rooms: RawListing[];
  estates: UrEstateObservation[];
  unplaced: { code: string; name: string }[];
}

/** A sweep in progress. It only resumes a sweep of the same `scope` (cities and box). */
export interface UrSweepCheckpoint {
  schemaVersion: 1;
  scope: string;
  capturedAt: string;
  markers: UrMarker[];
  cities: UrCityCheckpoint[];
  /** Present once every held room UR stopped listing was asked about. */
  asked?: { gone: UrRoomGone[]; stillAnswering: string[] };
  calls: number;
}

export const urSweepScope = (options: Pick<UrSweepOptions, "cities" | "box">): string =>
  JSON.stringify({ cities: options.cities.map((city) => city.code), box: options.box });

const ROOM_ID = /^ur-(\d{2}_\d{3}[0-9a-z])-(\d{9})$/;

export async function sweepUr(api: UrApi, options: UrSweepOptions): Promise<UrSweep> {
  const scope = urSweepScope(options);
  const resumed = options.resume?.schemaVersion === 1 && options.resume.scope === scope ? options.resume : undefined;
  const capturedAt = resumed?.capturedAt ?? options.now();
  let calls = 0;
  // Status 0 is a request that never got an answer (connection dropped, the page's own timeout):
  // any call is asked once more, paced like every other call.
  const call = async (endpoint: string, params: Parameters<UrApi["call"]>[1]) => {
    const ask = async () => {
      if (calls++) await options.pause();
      return api.call(endpoint, params);
    };
    try { return await ask(); } catch (error) {
      if (!(error instanceof UrApiError) || error.status !== 0) throw error;
      options.log?.(`${endpoint}: UR gave no answer; asking once more`);
      return ask();
    }
  };
  // UR answers an occasional HTTP 500 for one room among hundreds (2026-11-24, 2026-12-04), which
  // would discard a 17-minute sweep. A room or marker call is asked once more; a second 500 fails the sweep.
  const roomCall: typeof call = async (endpoint, params) => {
    try { return await call(endpoint, params); } catch (error) {
      if (!(error instanceof UrApiError) || error.status !== 500) throw error;
      options.log?.(`${endpoint}: UR answered HTTP 500; asking once more`);
      return call(endpoint, params);
    }
  };

  const checkpoint: UrSweepCheckpoint = resumed
    ? { ...resumed, cities: resumed.cities.filter((done) => options.cities.some((city) => city.code === done.code)) }
    : { schemaVersion: 1, scope, capturedAt, cities: [], calls: 0,
        markers: parseMarkers(await roomCall("bukken/search/map_marker/", markerParams(options.box))) };
  const save = async () => {
    checkpoint.calls = (resumed?.calls ?? 0) + calls;
    await options.saveCheckpoint?.(checkpoint);
  };
  if (resumed) options.log?.(`resuming the sweep of ${capturedAt}: ${checkpoint.cities.length} of ${options.cities.length} municipalities already read`);
  else await save();
  const markers = new Map<string, UrMarker>(checkpoint.markers.map((marker) => [marker.code, marker]));
  const sweep: UrSweep = { capturedAt, rooms: [], estates: [], unplaced: [], gone: [], stillAnswering: [], skippedCities: [], calls: 0 };
  const seen = new Set<string>();
  const estateOf = new Map<string, { city: UrCityQuery; estate: UrEstateRow }>();
  const add = (city: UrCityQuery, read: UrCityCheckpoint) => {
    if (read.skipped) { sweep.skippedCities.push(city.code); return; }
    for (const estate of read.estateRows) estateOf.set(estate.code, { city, estate });
    for (const room of read.rooms) seen.add(room.id!);
    sweep.rooms.push(...read.rooms);
    sweep.estates.push(...read.estates);
    sweep.unplaced.push(...read.unplaced);
  };

  for (const city of options.cities) {
    const done = checkpoint.cities.find((read) => read.code === city.code);
    if (done) { add(city, done); continue; }
    const read: UrCityCheckpoint = { code: city.code, estateRows: [], rooms: [], estates: [], unplaced: [] };
    const finish = async () => { checkpoint.cities.push(read); add(city, read); await save(); };
    const estates: UrEstateRow[] = [];
    const readEstates = async () => {
      estates.length = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = parseEstateRows(await call("bukken/result/bukken_result/", estateListParams(city, page, ESTATE_PAGE_SIZE)));
        estates.push(...rows.filter((row) => !estates.some((known) => known.code === row.code)));
        if (rows.length < ESTATE_PAGE_SIZE || estates.length >= (rows[0]?.estateCount ?? 0)) break;
      }
    };
    try {
      try { await readEstates(); } catch (error) {
        if (!city.optional || !(error instanceof UrApiError) || error.status !== 500) throw error;
        await readEstates();
      }
    } catch (error) {
      if (!city.optional || !(error instanceof UrApiError) || error.status !== 500) throw error;
      read.skipped = true;
      options.log?.(`${city.label}: UR answered HTTP 500 twice; skipped, nothing concluded about it`);
      await finish();
      continue;
    }
    options.log?.(`${city.label}: ${estates.length} estates, ${estates.reduce((sum, estate) => sum + estate.roomCount, 0)} vacant rooms`);
    read.estateRows = estates;
    for (const estate of estates) {
      const rooms: UrRoomRow[] = [];
      for (let page = 0; estate.roomCount > 0 && page < MAX_PAGES; page++) {
        const rows = parseRoomRows(await roomCall("bukken/detail/detail_bukken_room/", roomListParams(estate, page)));
        rooms.push(...rows.filter((row) => !rooms.some((known) => known.jkss === row.jkss)));
        if (rows.length < ROOMS_PER_PAGE || rooms.length >= (rows[0]?.roomCount ?? 0)) break;
      }
      for (const room of rooms) {
        const detail = parseRoomDetail(await roomCall("bukken/detail/detail_room/", roomDetailParams(estate, room.jkss)));
        const listing = roomListing(city, estate, room, detail, capturedAt);
        read.rooms.push(listing);
      }
      const observation = estateObservation(city, estate, markers.get(estate.code), rooms, capturedAt);
      if (observation) read.estates.push(observation);
      else read.unplaced.push({ code: estate.code, name: estate.name });
    }
    await finish();
  }

  // Rooms UR stopped listing: ask for each one, in a swept estate only.
  for (const id of checkpoint.asked ? [] : options.knownRoomIds) {
    const match = ROOM_ID.exec(id);
    const owner = match ? estateOf.get(match[1]) : undefined;
    if (!match || !owner || seen.has(id)) continue;
    const detail = parseRoomDetail(await roomCall("bukken/detail/detail_room/", roomDetailParams(owner.estate, match[2])));
    if (detail) sweep.stillAnswering.push(id);
    else sweep.gone.push({ id, checkedAt: options.now(), evidence: "UR detail_room returned no room (no longer advertised)" });
  }
  if (checkpoint.asked) { sweep.gone = checkpoint.asked.gone; sweep.stillAnswering = checkpoint.asked.stillAnswering; }
  else { checkpoint.asked = { gone: sweep.gone, stillAnswering: sweep.stillAnswering }; await save(); }
  sweep.calls = checkpoint.calls;
  return sweep;
}
