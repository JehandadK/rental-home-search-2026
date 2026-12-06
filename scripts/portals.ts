/**
 * Portal pauses (src/collectors/shared/portalGate.ts).
 *
 *   npm run portals                      which portals are paused, until when and why
 *   npm run portals -- --clear <host>    lift one pause (e.g. www.athome.co.jp)
 *   npm run portals -- --clear all       lift every pause
 *
 * Lift a pause only once the portal answers a person normally again: open it in
 * the shared browser (`npm run browser`), pass its check by hand if it shows
 * one, then clear. Clearing does not get a collector past a block that is
 * still there; it only lets the next one find out by asking again.
 */
import { portalGate } from "../src/collectors/shared/portalGate";

const args = process.argv.slice(2);
const gate = portalGate();
const clear = args.indexOf("--clear");

if (clear >= 0) {
  const host = args[clear + 1];
  if (!host) throw new Error("--clear needs a host, or `all`");
  const lifted = await gate.lift(host === "all" ? undefined : host);
  console.log(lifted.length ? `Lifted: ${lifted.join(", ")}` : `Nothing to lift for ${host}.`);
} else {
  const pauses = await gate.pauses();
  if (!pauses.length) console.log("No portal is paused.");
  const time = (iso: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Tokyo", hour12: false }).format(new Date(iso)) + " JST";
  for (const pause of pauses) {
    console.log(`${pause.host.padEnd(24)} paused until ${time(pause.until)} · refusal ${pause.trips} in a row · ${pause.reason}`);
  }
  if (pauses.length) console.log("\nCollectors send this portal nothing until then. Lift one with `npm run portals -- --clear <host>`.");
}
