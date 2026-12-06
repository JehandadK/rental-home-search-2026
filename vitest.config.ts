import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    // Tests never read or write this checkout's portal pauses (portalGate.ts); the gate's own tests pass a path.
    env: { PORTAL_GATE: "off" },
    // scripts/ holds CLI tests; tools/ holds the architecture test.
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.ts", "tools/**/*.test.ts"],
  },
});
