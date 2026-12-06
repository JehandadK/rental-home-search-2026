import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cachedChromium, globalPlaywrightCores, playwrightCacheDir } from "./playwrightBridge";

describe("finding a cached Chromium", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "pw-cache-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  const install = async (...parts: string[]) => {
    const path = join(home, ...parts);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
    return path;
  };

  it("looks in each platform's Playwright cache", () => {
    expect(playwrightCacheDir({ platform: "darwin", home: "/Users/me", env: {} })).toBe(join("/Users/me", "Library", "Caches", "ms-playwright"));
    expect(playwrightCacheDir({ platform: "linux", home: "/home/me", env: {} })).toBe(join("/home/me", ".cache", "ms-playwright"));
    expect(playwrightCacheDir({ platform: "linux", home: "/home/me", env: { XDG_CACHE_HOME: "/var/cache/me" } })).toBe(join("/var/cache/me", "ms-playwright"));
    expect(playwrightCacheDir({ platform: "win32", home: "C:\\Users\\me", env: { LOCALAPPDATA: "D:\\Local" } })).toBe(join("D:\\Local", "ms-playwright"));
    expect(playwrightCacheDir({ platform: "linux", home: "/home/me", env: { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" } })).toBe("/opt/browsers");
    expect(playwrightCacheDir({ platform: "linux", home: "/home/me", env: { PLAYWRIGHT_BROWSERS_PATH: "0" } })).toBeUndefined();
  });

  it("finds the newest revision on macOS, in either folder layout", async () => {
    const host = { platform: "darwin" as const, home, env: {} };
    await install("Library", "Caches", "ms-playwright", "chromium-1100", "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium");
    const newest = await install("Library", "Caches", "ms-playwright", "chromium-1200", "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
    await mkdir(join(home, "Library", "Caches", "ms-playwright", "chromium-1300"), { recursive: true });
    // 1300 holds no executable, so 1200 is the newest usable one; revisions sort as numbers (1200 > 900).
    await install("Library", "Caches", "ms-playwright", "chromium-900", "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium");
    expect(cachedChromium(false, host)).toBe(newest);
    expect(cachedChromium(true, host)).toBeUndefined();
  });

  it("finds it on Linux and Windows too, headed and headless", async () => {
    const linux = { platform: "linux" as const, home, env: {} };
    const headed = await install(".cache", "ms-playwright", "chromium-1200", "chrome-linux", "chrome");
    const shell = await install(".cache", "ms-playwright", "chromium_headless_shell-1200", "chrome-headless-shell-linux64", "chrome-headless-shell");
    await install(".cache", "ms-playwright", "chromium-tip-of-tree", "chrome-linux", "chrome");
    expect(cachedChromium(false, linux)).toBe(headed);
    expect(cachedChromium(true, linux)).toBe(shell);

    const windows = { platform: "win32" as const, home, env: { LOCALAPPDATA: join(home, "Local") } };
    const exe = await install("Local", "ms-playwright", "chromium-1200", "chrome-win64", "chrome.exe");
    expect(cachedChromium(false, windows)).toBe(exe);
  });

  it("finds nothing where there is no cache", () => {
    expect(cachedChromium(false, { platform: "linux", home: join(home, "nobody"), env: {} })).toBeUndefined();
  });

  it("looks for a global playwright-core where each platform installs one", () => {
    expect(globalPlaywrightCores("darwin", {})).toContain("/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright-core");
    expect(globalPlaywrightCores("linux", {})).toContain("/usr/lib/node_modules/playwright-core");
    expect(globalPlaywrightCores("win32", { APPDATA: "C:\\Roaming" })).toEqual([
      join("C:\\Roaming", "npm", "node_modules", "@playwright", "cli", "node_modules", "playwright-core"), join("C:\\Roaming", "npm", "node_modules", "playwright-core")]);
    expect(globalPlaywrightCores("win32", {})).toEqual([]);
  });
});
