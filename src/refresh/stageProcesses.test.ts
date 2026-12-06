import { describe, expect, it } from "vitest";
import { processIsAlive } from "../node/jsonFile";
import { StageProcesses } from "./stageProcesses";

/** A stage that starts a long-lived descendant (as npm starts tsx, node and a browser) and prints both PIDs. */
const STAGE = `
  const { spawn } = require("node:child_process");
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
  console.log(JSON.stringify({ stage: process.pid, grandchild: grandchild.pid }));
  setInterval(() => {}, 1000);
`;
/** The same, ignoring the polite signals, as a hung collector would. */
const DEAF = `process.on("SIGTERM", () => {}); process.on("SIGINT", () => {});${STAGE}`;

async function started(processes: StageProcesses, script: string): Promise<{ stage: number; grandchild: number }> {
  const child = processes.spawn(process.execPath, ["-e", script]);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (chunk) => resolve(JSON.parse(String(chunk))));
  });
}

const gone = async (pid: number) => {
  for (let i = 0; i < 100 && processIsAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return !processIsAlive(pid);
};

describe.skipIf(process.platform === "win32")("refresh stage processes", () => {
  it("stops a stage together with the processes it started", async () => {
    const processes = new StageProcesses();
    const pids = await started(processes, STAGE);
    expect(processIsAlive(pids.stage) && processIsAlive(pids.grandchild)).toBe(true);

    expect(await processes.stopAll("SIGTERM")).toBe(1);
    expect(await gone(pids.stage)).toBe(true);
    expect(await gone(pids.grandchild)).toBe(true);
    expect(processes.count).toBe(0);
  });

  it("kills a stage that ignores the signal once the grace period is over", async () => {
    const processes = new StageProcesses();
    const pids = await started(processes, DEAF);
    await processes.stopAll("SIGTERM", 100);
    expect(await gone(pids.stage)).toBe(true);
    expect(await gone(pids.grandchild)).toBe(true);
  });

  it("starts nothing once it is stopping, and forgets a stage that ended by itself", async () => {
    const processes = new StageProcesses();
    const child = processes.spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => child.once("close", resolve));
    expect(processes.count).toBe(0);
    expect(await processes.stopAll()).toBe(0);
    expect(processes.stopping).toBe(true);
    expect(() => processes.spawn(process.execPath, ["-e", ""])).toThrow("stopping");
  });
});
