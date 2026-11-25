/**
 * Packed JSON: a lossless encoding for documents that repeat the same keys and
 * strings many times (a property document names `firstObservedAt` once per
 * reported value, and the same ad key and capture time dozens of times).
 *
 * It knows nothing about what it packs, so the document's schema can change
 * without touching it:
 *   - an object is `[shape + 1, ...values]`; `shapes[shape]` lists its keys in
 *     order, once for every object that has exactly those keys;
 *   - an array is `[0, ...items]`;
 *   - a string worth sharing is `"^" + its index in `strings`, in base 36`; any
 *     other string is itself, with one more `^` in front when it starts with one;
 *   - numbers, booleans and null are themselves.
 *
 * Unpacking returns exactly what `JSON.parse(JSON.stringify(value))` would:
 * same values, same key order. Packing walks the value recursively, which suits
 * documents a few levels deep, not ones nested thousands of levels.
 */
export const PACKED_JSON_FORMAT = 1;

export interface PackedJson {
  packed: typeof PACKED_JSON_FORMAT;
  shapes: string[][];
  strings: string[];
  root: unknown;
}

const REFERENCE = "^";

/** Sharing pays once the copies it removes outweigh the table entry (a reference is about five characters). */
const worthSharing = (text: string, count: number) => (count - 1) * (text.length + 2) > 5 * count + 1;

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** What JSON.stringify would keep of an object: its own keys whose value is not undefined. */
function entriesOf(value: object): [string, unknown][] {
  if (!isPlainObject(value)) throw new TypeError("Packed JSON holds only plain objects, arrays and JSON values");
  return Object.entries(value).filter(([, item]) => item !== undefined);
}

function checkValue(value: unknown): void {
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new TypeError(`Packed JSON cannot hold a ${typeof value}`);
  }
}

export function packJson(value: unknown): PackedJson {
  const counts = new Map<string, number>();
  const count = (node: unknown): void => {
    checkValue(node);
    if (typeof node === "string") counts.set(node, (counts.get(node) ?? 0) + 1);
    else if (Array.isArray(node)) node.forEach(count);
    else if (node !== null && typeof node === "object") entriesOf(node).forEach(([, item]) => count(item));
  };
  count(value);

  const shapes: string[][] = [];
  const shapeIndex = new Map<string, number>();
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();

  const pack = (node: unknown): unknown => {
    if (node === undefined) return null;
    if (typeof node === "number") return Number.isFinite(node) ? node : null;
    if (typeof node === "string") {
      if (!worthSharing(node, counts.get(node) ?? 0)) return node.startsWith(REFERENCE) ? REFERENCE + node : node;
      let index = stringIndex.get(node);
      if (index === undefined) {
        index = strings.push(node) - 1;
        stringIndex.set(node, index);
      }
      return REFERENCE + index.toString(36);
    }
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return [0, ...node.map(pack)];
    const entries = entriesOf(node);
    const keys = entries.map(([key]) => key);
    const id = JSON.stringify(keys);
    let shape = shapeIndex.get(id);
    if (shape === undefined) {
      shape = shapes.push(keys) - 1;
      shapeIndex.set(id, shape);
    }
    return [shape + 1, ...entries.map(([, item]) => pack(item))];
  };

  return { packed: PACKED_JSON_FORMAT, shapes, strings, root: pack(value) };
}

/** Has the outline of a packed file, of any format version; `unpackJson` refuses a version it does not know. */
export function isPackedJson(value: unknown): value is PackedJson {
  if (typeof value !== "object" || value === null || !("packed" in value) || !("root" in value)) return false;
  const { shapes, strings } = value as Partial<PackedJson>;
  return Array.isArray(shapes) && Array.isArray(strings);
}

const REFERENCE_INDEX = /^[0-9a-z]+$/;

export function unpackJson(file: PackedJson): unknown {
  if (file.packed !== PACKED_JSON_FORMAT || !Array.isArray(file.shapes) || !Array.isArray(file.strings)) {
    throw new Error(`Unsupported packed JSON format: ${String(file.packed)}`);
  }
  const unpack = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (!node.startsWith(REFERENCE)) return node;
      if (node.startsWith(REFERENCE, 1)) return node.slice(1);
      const text = REFERENCE_INDEX.test(node.slice(1)) ? file.strings[Number.parseInt(node.slice(1), 36)] : undefined;
      if (typeof text !== "string") throw new Error(`Packed JSON refers to a missing string: ${node}`);
      return text;
    }
    if (!Array.isArray(node)) return node;
    const [tag, ...items] = node as unknown[];
    if (tag === 0) return items.map(unpack);
    const keys = typeof tag === "number" && Number.isInteger(tag) && tag > 0 ? file.shapes[tag - 1] : undefined;
    if (!Array.isArray(keys) || keys.length !== items.length || keys.some((key) => typeof key !== "string")) {
      throw new Error(`Packed JSON has a malformed object (shape ${String(tag)})`);
    }
    // fromEntries defines own properties, so a key such as `__proto__` stays data.
    return Object.fromEntries(keys.map((key, index) => [key, unpack(items[index])]));
  };
  return unpack(file.root);
}
