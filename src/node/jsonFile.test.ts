import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileLockTimeoutError, updateJsonFile, withFileLock, writeJsonAtomically } from "./jsonFile";

const roots: string[] = [];

async function tempDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rental-data-store-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("JSON filesystem primitives", () => {
  it("serializes concurrent operations on the same path", async () => {
    const dir = await tempDirectory();
    const target = join(dir, "records.json");
    let active = 0;
    let maximumActive = 0;
    const operation = () => withFileLock(target, async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
    });

    await Promise.all([operation(), operation(), operation()]);

    expect(maximumActive).toBe(1);
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it("writes valid JSON via unique temp files and leaves no lock/temp artifacts", async () => {
    const dir = await tempDirectory();
    const target = join(dir, "records.json");
    await Promise.all(
      Array.from({ length: 8 }, (_, value) => writeJsonAtomically(target, { value })),
    );

    const result = JSON.parse(await readFile(target, "utf8")) as { value: number };
    expect(result.value).toBeGreaterThanOrEqual(0);
    expect(result.value).toBeLessThan(8);
    await expect(readdir(dir)).resolves.toEqual(["records.json"]);
  });

  it("keeps the last committed file intact when serialization fails", async () => {
    const dir = await tempDirectory();
    const target = join(dir, "records.json");
    await writeFile(target, '{"value":"committed"}\n', "utf8");
    const circular: { self?: unknown } = {};
    circular.self = circular;

    await expect(writeJsonAtomically(target, circular)).rejects.toThrow();
    await expect(readFile(target, "utf8")).resolves.toBe('{"value":"committed"}\n');
    await expect(readdir(dir)).resolves.toEqual(["records.json"]);
  });

  it("serializes read/modify/write transactions without losing concurrent updates", async () => {
    const dir = await tempDirectory();
    const target = join(dir, "counter.json");
    await Promise.all(Array.from({ length: 12 }, () =>
      updateJsonFile(target, () => ({ count: 0 }), async (current) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return { count: current.count + 1 };
      }),
    ));
    await expect(readFile(target, "utf8")).resolves.toContain('"count": 12');
  });

  it("does not automatically break a lock whose owner may still be active", async () => {
    const dir = await tempDirectory();
    const target = join(dir, "records.json");
    const lockPath = `${target}.lock`;
    await writeFile(lockPath, JSON.stringify({ token: "live", pid: process.pid, acquiredAt: "now" }), "utf8");

    await expect(
      withFileLock(target, async () => undefined, { timeoutMs: 30, pollMs: 5 }),
    ).rejects.toBeInstanceOf(FileLockTimeoutError);
    await expect(readFile(lockPath, "utf8")).resolves.toContain(String(process.pid));
  });

  describe("a lock whose owner has exited", () => {
    /** A PID that is not running: a child that has already exited. */
    async function deadPid(): Promise<number> {
      const { spawn } = await import("node:child_process");
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await new Promise((resolve) => child.once("exit", resolve));
      return child.pid!;
    }

    it("is cleared, and the waiter takes the lock", async () => {
      const dir = await tempDirectory();
      const target = join(dir, "records.json");
      await writeFile(`${target}.lock`, JSON.stringify({ token: "dead", pid: await deadPid(), acquiredAt: "2026-12-04T10:00:00.000Z" }), "utf8");

      await expect(withFileLock(target, async () => "ran", { timeoutMs: 200, pollMs: 5 })).resolves.toBe("ran");
      await expect(readdir(dir)).resolves.toEqual([]);
    });

    it("is cleared once when several waiters find it, and they still run one at a time", async () => {
      const dir = await tempDirectory();
      const target = join(dir, "records.json");
      await writeFile(`${target}.lock`, JSON.stringify({ token: "dead", pid: await deadPid(), acquiredAt: "x" }), "utf8");
      let active = 0, maximumActive = 0;
      await Promise.all(Array.from({ length: 6 }, () => withFileLock(target, async () => {
        maximumActive = Math.max(maximumActive, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
      }, { timeoutMs: 2_000, pollMs: 2 })));
      expect(maximumActive).toBe(1);
      await expect(readdir(dir)).resolves.toEqual([]);
    });

    it("is left alone when it names no PID or cannot be read", async () => {
      const dir = await tempDirectory();
      for (const [name, content] of [["no-pid", JSON.stringify({ token: "t", acquiredAt: "x" })], ["unreadable", ""], ["no-token", JSON.stringify({ pid: await deadPid() })]] as const) {
        const target = join(dir, `${name}.json`);
        await writeFile(`${target}.lock`, content, "utf8");
        await expect(withFileLock(target, async () => undefined, { timeoutMs: 30, pollMs: 5 })).rejects.toBeInstanceOf(FileLockTimeoutError);
        await expect(readFile(`${target}.lock`, "utf8")).resolves.toBe(content);
      }
    });
  });
});
