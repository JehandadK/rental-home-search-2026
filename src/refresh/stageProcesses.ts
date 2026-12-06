/**
 * The stage processes a refresh has running, so that stopping the refresh stops them.
 *
 * A stage is `npm run …`, which starts tsx, which starts node, which may start a
 * browser. Signalling npm alone leaves the rest running, still loading portal
 * pages and writing data after the refresh has released its lock. Each stage is
 * therefore started as the leader of its own process group, and stopping signals
 * the whole group: first with the signal the refresh received, then, for any
 * group still alive after a grace period, with SIGKILL.
 *
 * (A stage in its own group no longer receives the terminal's Ctrl-C directly;
 * it receives it from here, like every other stop.)
 */
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";

const POSIX = process.platform !== "win32";

export class StageProcesses {
  private readonly running = new Set<ChildProcessWithoutNullStreams>();
  private stopped = false;

  /** True once `stopAll` was called: no further stage may start. */
  get stopping(): boolean { return this.stopped; }
  get count(): number { return this.running.size; }

  spawn(command: string, args: readonly string[], options: SpawnOptionsWithoutStdio = {}): ChildProcessWithoutNullStreams {
    if (this.stopped) throw new Error("The refresh is stopping; no further stage is started");
    const child = spawn(command, args, { ...options, detached: POSIX });
    this.running.add(child);
    // `close` (not `exit`): the group may outlive its leader while a descendant holds the output pipes.
    child.once("close", () => this.running.delete(child));
    child.once("error", () => { if (child.pid === undefined) this.running.delete(child); });
    return child;
  }

  private signal(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      if (POSIX) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* already gone */ }
  }

  /**
   * Stop every running stage and wait for them to end. Returns how many were running.
   * `graceMs` is how long a stage gets to close its browser before it is killed.
   */
  async stopAll(signal: NodeJS.Signals = "SIGTERM", graceMs = 5_000): Promise<number> {
    this.stopped = true;
    const children = [...this.running];
    if (!children.length) return 0;
    const closed = Promise.all(children.map((child) => new Promise<void>((resolve) => {
      if (!this.running.has(child)) resolve();
      else child.once("close", () => resolve());
    })));
    const within = (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
      return Promise.race([closed.then(() => true), timeout]).finally(() => clearTimeout(timer));
    };
    for (const child of children) this.signal(child, signal);
    if (!(await within(graceMs))) {
      for (const child of children) if (this.running.has(child)) this.signal(child, "SIGKILL");
      await within(2_000);
    }
    return children.length;
  }
}
