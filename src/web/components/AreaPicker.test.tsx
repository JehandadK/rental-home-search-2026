// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReferenceBoundary, ReferenceCity } from "../../domain/referenceData";
import { AreaPicker, type AreaCity } from "./AreaPicker";

// jsdom has no canvas; the overview then simply is not drawn, and clicks still work.
beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const square = (lon: number, lat: number, size = 0.1): ReferenceBoundary["geometry"] => ({
  type: "Polygon",
  coordinates: [[[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]],
});

const makeCity = (city: ReferenceCity, lon: number, lat = 35): AreaCity => ({
  city,
  boundaries: [{ id: `b-${city.id}`, cityId: city.id, geometry: square(lon, lat) }],
  extent: { minLon: lon, maxLon: lon + 0.1, minLat: lat, maxLat: lat + 0.1 },
});

const SOKA: ReferenceCity = { id: "soka", name: "Soka", nameLocal: "草加市", prefecture: "埼玉県", prefectureEn: "Saitama", code: "11221" };
const KOSHIGAYA: ReferenceCity = { id: "koshigaya", name: "Koshigaya", nameLocal: "越谷市", prefecture: "埼玉県", prefectureEn: "Saitama", code: "11222" };
const ADACHI: ReferenceCity = { id: "adachi", name: "Adachi", nameLocal: "足立区", prefecture: "東京都", prefectureEn: "Tokyo", code: "13121" };

// Soka and Adachi are far apart, so the overview has an empty gap between them.
const CITIES = [makeCity(SOKA, 139.0), makeCity(KOSHIGAYA, 139.1), makeCity(ADACHI, 139.3)];

function setup(selected: string[] = ["soka"], language: "en" | "ja" = "en") {
  const onChange = vi.fn<(next: ReadonlySet<string>) => void>();
  const onReset = vi.fn();
  const onLanguage = vi.fn();
  const onClose = vi.fn();
  const view = (chosen: string[], lang: "en" | "ja") => (
    <AreaPicker cities={CITIES} borders={[]} selected={new Set(chosen)} onChange={onChange} onReset={onReset}
      language={lang} onLanguage={onLanguage} onClose={onClose} />
  );
  const { rerender } = render(view(selected, language));
  return { onChange, onReset, onLanguage, onClose, rerender: (chosen: string[], lang: "en" | "ja" = "en") => rerender(view(chosen, lang)) };
}

/** The overview's canvas, sized as the component draws it: 300 x 250 CSS px at the page origin. */
function overview() {
  const canvas = screen.getByLabelText("Click a municipality to show or hide it") as HTMLCanvasElement;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 250, width: 300, height: 250, x: 0, y: 0, toJSON: () => ({}) });
  return canvas;
}
// The region is 0.4 degrees wide and limited by width: x = 6 + 288 * (lon - 139) / 0.4, vertically centred.
const xOf = (lon: number) => 6 + (288 * (lon - 139)) / 0.4;
const Y_MID = 125;

const selectedOf = (onChange: ReturnType<typeof setup>["onChange"]) => [...onChange.mock.lastCall![0]].sort();

describe("AreaPicker header", () => {
  it("counts the cities shown", () => {
    setup(["soka", "adachi"]);
    expect(screen.getByText("2 shown")).toBeTruthy();
  });

  it("switches the name language and shows which is in force", () => {
    const { onLanguage } = setup(["soka"], "en");
    expect(screen.getByRole("button", { name: "EN" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "日本語" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "日本語" }));
    expect(onLanguage).toHaveBeenCalledWith("ja");
    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(onLanguage).toHaveBeenCalledWith("en");
  });

  it("closes from its close button", () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Close areas" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("is a labelled dialog", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Map areas" })).toBeTruthy();
  });
});

describe("AreaPicker bulk buttons", () => {
  it("returns to the search area", () => {
    const { onReset } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Search area" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("selects every city with All and none with None", () => {
    const { onChange } = setup(["soka"]);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(selectedOf(onChange)).toEqual(["adachi", "koshigaya", "soka"]);
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(selectedOf(onChange)).toEqual([]);
  });
});

describe("AreaPicker prefecture list", () => {
  it("lists prefectures in code order with how many of their cities are shown", () => {
    setup(["soka"]);
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("Saitama")).toBeTruthy();
    expect(within(rows[0]).getByText("1/2")).toBeTruthy();
    expect(within(rows[1]).getByText("Tokyo")).toBeTruthy();
    expect(within(rows[1]).getByText("0/1")).toBeTruthy();
  });

  it("names prefectures and cities in the chosen language", () => {
    setup(["soka"], "ja");
    expect(screen.getByText("埼玉県")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show 埼玉県 cities" }));
    expect(screen.getByRole("checkbox", { name: "草加市" })).toBeTruthy();
  });

  it("keeps the cities folded until the prefecture is expanded", () => {
    setup();
    expect(screen.queryByRole("checkbox", { name: "Soka" })).toBeNull();
    const expand = screen.getByRole("button", { name: "Show Saitama cities" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "Soka" })).toBeTruthy();
    fireEvent.click(expand);
    expect(screen.queryByRole("checkbox", { name: "Soka" })).toBeNull();
  });

  it("adds and removes a city from its checkbox", () => {
    const { onChange } = setup(["soka"]);
    fireEvent.click(screen.getByRole("button", { name: "Show Saitama cities" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Koshigaya" }));
    expect(selectedOf(onChange)).toEqual(["koshigaya", "soka"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Soka" }));
    expect(selectedOf(onChange)).toEqual([]);
  });

  it("takes a whole prefecture at once, and drops it again", () => {
    const { onChange } = setup(["adachi"]);
    const saitama = screen.getByRole("checkbox", { name: "Saitama" }) as HTMLInputElement;
    expect(saitama.checked).toBe(false);
    fireEvent.click(saitama);
    expect(selectedOf(onChange)).toEqual(["adachi", "koshigaya", "soka"]);

    cleanup();
    const second = setup(["soka", "koshigaya", "adachi"]);
    const checked = screen.getByRole("checkbox", { name: "Saitama" }) as HTMLInputElement;
    expect(checked.checked).toBe(true);
    fireEvent.click(checked);
    expect(selectedOf(second.onChange)).toEqual(["adachi"]);
  });

  it("shows a prefecture with only some cities as partly ticked", () => {
    setup(["soka"]);
    const saitama = screen.getByRole("checkbox", { name: "Saitama" }) as HTMLInputElement;
    expect(saitama.checked).toBe(false);
    expect(saitama.indeterminate).toBe(true);
    const tokyo = screen.getByRole("checkbox", { name: "Tokyo" }) as HTMLInputElement;
    expect(tokyo.indeterminate).toBe(false);
  });

  it("follows a changed selection", () => {
    const { rerender } = setup(["soka"]);
    rerender(["soka", "koshigaya"]);
    expect((screen.getByRole("checkbox", { name: "Saitama" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("2/2")).toBeTruthy();
    expect(screen.getByText("2 shown")).toBeTruthy();
  });
});

describe("AreaPicker search", () => {
  const search = (text: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value: text } });

  it("finds a city by its English or local name, opening its prefecture", () => {
    setup();
    search("koshi");
    expect(screen.getByRole("checkbox", { name: "Koshigaya" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Soka" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Tokyo" })).toBeNull();

    search("草加");
    expect(screen.getByRole("checkbox", { name: "Soka" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Koshigaya" })).toBeNull();
  });

  it("matches a prefecture name and lists its cities", () => {
    setup();
    search("tokyo");
    expect(screen.getByRole("checkbox", { name: "Adachi" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Saitama" })).toBeNull();
  });

  it("shows no prefectures when nothing matches, and everything again when cleared", () => {
    setup();
    search("zzz");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    search("");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("asks in the chosen language", () => {
    const { rerender } = setup(["soka"], "en");
    expect(screen.getByPlaceholderText("Find a city…")).toBeTruthy();
    rerender(["soka"], "ja");
    expect(screen.getByPlaceholderText("市区町村を検索…")).toBeTruthy();
  });
});

describe("AreaPicker overview map", () => {
  it("adds a city that is clicked on the map", () => {
    const { onChange } = setup(["soka"]);
    const canvas = overview();
    fireEvent.click(canvas, { clientX: xOf(139.15), clientY: Y_MID });
    expect(selectedOf(onChange)).toEqual(["koshigaya", "soka"]);
  });

  it("removes a selected city that is clicked on the map", () => {
    const { onChange } = setup(["soka"]);
    fireEvent.click(overview(), { clientX: xOf(139.05), clientY: Y_MID });
    expect(selectedOf(onChange)).toEqual([]);
  });

  it("does nothing when the click lands between cities", () => {
    const { onChange } = setup(["soka"]);
    fireEvent.click(overview(), { clientX: xOf(139.25), clientY: Y_MID });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("does nothing when the click lands above the cities", () => {
    const { onChange } = setup(["soka"]);
    fireEvent.click(overview(), { clientX: xOf(139.05), clientY: 2 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("names the city under the pointer, and goes back to the hint when it leaves", () => {
    setup();
    const canvas = overview();
    expect(screen.getByText("Click a municipality to show or hide it", { selector: "span" })).toBeTruthy();
    fireEvent.pointerMove(canvas, { clientX: xOf(139.35), clientY: Y_MID });
    expect(screen.getByText("Adachi, Tokyo")).toBeTruthy();
    fireEvent.pointerLeave(canvas);
    expect(screen.queryByText("Adachi, Tokyo")).toBeNull();
  });

  it("names the hovered city in Japanese with its prefecture", () => {
    setup(["soka"], "ja");
    fireEvent.pointerMove(overview(), { clientX: xOf(139.05), clientY: Y_MID });
    expect(screen.getByText("草加市（埼玉県）")).toBeTruthy();
  });

  it("names a city hovered in the list", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Show Saitama cities" }));
    const row = screen.getByRole("checkbox", { name: "Koshigaya" }).closest("label")!;
    fireEvent.pointerEnter(row);
    expect(screen.getByText("Koshigaya, Saitama")).toBeTruthy();
    fireEvent.pointerLeave(row);
    expect(screen.queryByText("Koshigaya, Saitama")).toBeNull();
  });
});
