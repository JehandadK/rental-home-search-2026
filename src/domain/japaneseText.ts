/** Full-width digits/punctuation → ASCII, shared by domain rules and source parsers. */
export function toHalfWidth(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[，、]/g, ",")
    .replace(/[／]/g, "/")
    .replace(/[　]/g, " ");
}

/** "4階/8階建" → { floor: "4階", totalFloors: 8 } · "1-2階/地上2階建" → 2 */
export function parseFloors(text: string | undefined | null): {
  floor: string | null;
  totalFloors: number | null;
} {
  if (!text) return { floor: null, totalFloors: null };
  const t = toHalfWidth(text).trim();
  const [left, right] = t.split("/");
  const total = (right ?? t).match(/(?:地上)?(\d+)\s*階建/);
  const floor = left && left !== t.split("/")[1] ? left.trim() : null;
  return {
    floor: floor && floor !== "" ? floor : null,
    totalFloors: total ? parseInt(total[1], 10) : null,
  };
}

/**
 * A station name reduced to what identifies the station, so an ad's spelling
 * meets the catalogue's: "獨協大学前（草加松原）駅", "獨協大学前駅" and the
 * catalogue's "獨協大学前〈草加松原〉" are one station, as are "鶴ケ島" and
 * "鶴ヶ島", and "武蔵野線東川口駅" is 東川口. Drops a leading line name, any
 * bracketed alias or qualifier, and the 駅 suffix; folds ヶ to ケ.
 */
export function stationKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[(〈《【\[][^)〉》】\]]*[)〉》】\]]/g, "")
    .replace(/\s+/g, "")
    .replace(/^.*(?:線|ライン)(?=.)/, "")
    .replace(/駅$/, "")
    .replace(/[ヶヵ]/g, "ケ");
}

/** True when two spellings name one station; an empty name matches nothing. */
export function isSameStation(a: string, b: string): boolean {
  const key = stationKey(a);
  return key !== "" && key === stationKey(b);
}
