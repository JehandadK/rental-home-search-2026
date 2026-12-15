import { describe, expect, it } from "vitest";
import type { PageCapture } from "./captureStore";
import { assertParsedFamilies } from "./captureValidation";
import { parseNiftyPage } from "../nifty/nifty";
import { parseRoomspotPage } from "../roomspot/roomspot";
import { parseAthomePage } from "../athome/athome";
import { parsePage as parseSuumoPage } from "../suumo/suumo";

const HOSTS = { suumo: "suumo.jp", athome: "www.athome.co.jp", roomspot: "www.roomspot.net", nifty: "myhome.nifty.com" };
const capture = (source: PageCapture["source"], html: string): PageCapture =>
  ({ schemaVersion: 1, source, city: "Soka", url: `https://${HOSTS[source]}/list/`, page: 1, capturedAt: "2026-12-04T10:00:00.000Z", httpStatus: 200, html });

/** One room per portal, as the parser reads it; `layout` fills the layout cell, `elsewhere` a cell the parser does not read. */
const PAGES: Record<PageCapture["source"], (layout: string, elsewhere?: string) => string> = {
  nifty: (layout, elsewhere = "") => `<div class="card"><header><h2>家の賃貸物件</h2><p>埼玉県草加市1丁目</p></header>
    <table class="result-bukken-table"><tbody class="click-area">
    <tr><td></td><td></td><td>2階</td><td><p>${layout}</p><p>50.5㎡</p></td><td class="bukken-info-rent"><p>8万円</p></td><td>${elsewhere}</td></tr>
    <tr><td><a href="/rent/saitama/sokashi_ct/detail_aabbcc/">詳細</a></td></tr></tbody></table></div>`,
  roomspot: (layout, elsewhere = "") => `<article class="data"><h2>テストハイツ</h2><table class="room_data"><tbody><tr>
    <td><a href="https://www.roomspot.net/rent/123">201</a></td><td class="kokoku-list-condition__floor">${elsewhere}</td>
    <td class="kokoku-list-condition__layout">${layout}</td></tr></tbody></table></article>`,
  athome: (layout, elsewhere = "") => `<div class="p-property"><div class="p-property__room--detailbox">
    <div class="p-property__room-floorplan"><span class="p-property__floor">${layout}</span></div><div class="moved">${elsewhere}</div></div></div>`,
  suumo: (layout, elsewhere = "") => `<div class="cassetteitem"><table class="cassetteitem_other"><tbody><tr class="js-cassette_link">
    <td><span class="cassetteitem_madori">${layout}</span></td><td class="moved">${elsewhere}</td></tr></tbody></table></div>`,
};
const SOURCES = Object.keys(PAGES) as PageCapture["source"][];

describe("a page whose rooms parse to nothing", () => {
  it.each(SOURCES)("%s: is accepted when every room is a one-room unit", (source) => {
    for (const layout of ["1K", "1R", "ワンルーム", "1LDK / 40.1㎡", "1SLDK"]) expect(() => assertParsedFamilies(capture(source, PAGES[source](layout)), [])).not.toThrow();
  });

  it.each(SOURCES)("%s: is refused when a layout cell holds a 2+ room layout", (source) => {
    for (const layout of ["2LDK", "3LK", "2SLDK / 61.5㎡", "１０ＬＤＫ"]) {
      expect(() => assertParsedFamilies(capture(source, PAGES[source](layout)), [])).toThrow("Family units were present but none parsed");
    }
  });

  it.each(SOURCES)("%s: is refused when the layout has moved out of the cell the parser reads", (source) => {
    // The cell now holds something else (the floor); the layout stands in another cell of the room.
    expect(() => assertParsedFamilies(capture(source, PAGES[source]("2階", "3LDK / 70.2㎡")), []))
      .toThrow(`1 of 1 ${source} room rows show a 2+ room layout but none parsed`);
    // Even a page of one-room units is refused then: nothing proves they are one-room units.
    expect(() => assertParsedFamilies(capture(source, PAGES[source]("2階", "")), []))
      .toThrow(`1 ${source} room rows were present but none parsed: no layout where the parser reads it`);
  });

  it("is not checked when rows parsed, or when the page has no rooms", () => {
    const source = "roomspot";
    expect(() => assertParsedFamilies(capture(source, PAGES[source]("2階", "3LDK")), [{ id: "x" } as never])).not.toThrow();
    expect(() => assertParsedFamilies(capture(source, "<p>no rooms here</p>"), [])).not.toThrow();
  });

  it("does not read a floor, a size or a price as a layout", () => {
    expect(() => assertParsedFamilies(capture("roomspot", PAGES.roomspot("1K / 25.2㎡", "12階 2.5万円 築2年")), [])).not.toThrow();
  });

  it("the parsers themselves read these fixtures the way the guard assumes", () => {
    // A moved Nifty column parses every row to nothing, silently: the case the guard exists for.
    expect(parseNiftyPage(PAGES.nifty("2階", "2LDK"), "Soka", 2026)).toEqual([]);
    expect(parseRoomspotPage(PAGES.roomspot("2階", "2LDK"), "Soka")).toEqual([]);
    expect(parseAthomePage(PAGES.athome("2階", "2LDK"), "Soka")).toEqual([]);
    expect(parseSuumoPage(PAGES.suumo("2階", "2LDK"), 2026)).toEqual([]);
  });
});
