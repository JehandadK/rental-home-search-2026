import * as cheerio from "cheerio";
import type { RawListing } from "../../domain/types";
import type { PageCapture } from "./captureStore";

/**
 * Per portal: the element that is one advertised room, and where in it the
 * parser reads the layout. Both are the parser's own selectors.
 */
const ROOMS: Record<PageCapture["source"], { row: string; layout: string }> = {
  suumo: { row: ".cassetteitem_other tbody tr.js-cassette_link", layout: ".cassetteitem_madori" },
  athome: { row: ".p-property__room--detailbox", layout: ".p-property__floor" },
  roomspot: { row: "article.data .room_data tbody tr", layout: ".kokoku-list-condition__layout" },
  nifty: { row: ".result-bukken-table tbody.click-area", layout: "tr:first-child td:nth-child(4)" },
};
/** The same layout cells, page-wide, for captures that carry them outside a room element. */
const LAYOUT_CELLS: Record<PageCapture["source"], string> = {
  suumo: ".cassetteitem_madori", athome: ".p-property__floor", roomspot: ".kokoku-list-condition__layout",
  nifty: ".result-bukken-table tbody.click-area tr:first-child td:nth-child(4)",
};

const text = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim();
/** A layout of two or more rooms, wherever it stands in a text: 2K, 3LDK, 2SLDK. */
const FAMILY_LAYOUT = /(?<![\d.])(?:[2-9]|[1-9]\d)\s*S?L?D?K(?![A-Za-z])/i;
/** Any layout at all, a one-room one included. */
const ANY_LAYOUT = /(?<![\d.])\d{1,2}\s*(?:S?L?D?K|R)(?![A-Za-z])|ワンルーム/i;

/**
 * A parser failure must not be mistaken for a page containing no family units.
 *
 * A page that parsed to nothing is accepted only when its rooms can be seen to
 * be one-room units. It is refused when
 *   - a layout cell holds a 2+ room layout (the parser dropped a room it could read);
 *   - a room element shows a 2+ room layout anywhere in its text (the layout moved
 *     out of the cell the parser reads: every row would parse to nothing, forever);
 *   - room elements are present but none has any layout where the parser reads it.
 * The first check reads the same cell as the parser and so cannot see a moved
 * column; the other two compare the rooms on the page with the rows parsed.
 */
export function assertParsedFamilies(capture: PageCapture, rows: readonly RawListing[]): void {
  if (rows.length) return;
  const $ = cheerio.load(capture.html);
  const familyCells = $(LAYOUT_CELLS[capture.source]).toArray().some((el) => FAMILY_LAYOUT.test(text($(el).text())));
  if (familyCells) throw new Error("Family units were present but none parsed; capture retained, source unchanged");

  const { row, layout } = ROOMS[capture.source];
  const rooms = $(row).toArray();
  if (!rooms.length) return;
  // Cell by cell: adjacent cells' texts must not run together ("201" + "3LDK").
  const cellTexts = (room: (typeof rooms)[number]) => $(room).find("*").addBack().contents().toArray()
    .filter((node) => node.type === "text").map((node) => text($(node).text())).filter(Boolean);
  const family = rooms.filter((room) => cellTexts(room).some((cell) => FAMILY_LAYOUT.test(cell))).length;
  if (family) {
    throw new Error(`${family} of ${rooms.length} ${capture.source} room rows show a 2+ room layout but none parsed: the layout is not where the parser reads it; capture retained, source unchanged`);
  }
  if (!rooms.some((room) => ANY_LAYOUT.test(text($(room).find(layout).text())))) {
    throw new Error(`${rooms.length} ${capture.source} room rows were present but none parsed: no layout where the parser reads it; capture retained, source unchanged`);
  }
}
