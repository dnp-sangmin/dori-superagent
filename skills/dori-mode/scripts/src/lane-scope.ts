import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

type Slice = NonNullable<Lane["slice"]>;
const parent = "dori-lanes";

/** Ends every process of the lane, whatever its parent or session. The answer goes into the close receipt. */
export const stopSlice = async (run: Runner, unit: string): Promise<string> => {
  const r = await run(["systemctl", "--user", "stop", unit], { timeoutMs: 120_000 });
  return r.code === 0 ? `${unit} stopped` : `${unit} not stopped: ${r.err.slice(0, 160)}`;
};

export const startSlice = async (deps: FlowDeps, key: string, warnings: string[]): Promise<Slice | undefined> => {
  const limits = deps.config.laneScope;
  if (!limits) return;
  if (process.platform !== "linux" || deps.config.laneRuntime === "omo-host") {
    warnings.push("LANE_SCOPE_WARNING laneScope needs a Linux terminal lane; launching without limits");
    return;
  }
  const probe = await deps.run(["systemd-run", "--user", "--scope", "true"], { timeoutMs: 5000 });
  if (probe.code !== 0) {
    warnings.push("LANE_SCOPE_WARNING systemd user scopes unavailable; launching without limits");
    return;
  }
  // A dash creates a sub-slice. Hex keeps keys flat; a fresh suffix isolates repeated keys and starts counters at zero.
  const id = Buffer.from(key).toString("hex") + crypto.randomUUID().replaceAll("-", "");
  const unit = `${parent}-${id}.slice`;
  const ctl = async (...args: string[]): Promise<string> => {
    const r = await deps.run(["systemctl", "--user", ...args], { timeoutMs: 5000 });
    if (r.code !== 0) throw new Error(`laneScope ${args[0]} failed: ${r.err}`);
    return r.out;
  };
  // Keep the slice alive after its last scope exits so watch can still read memory.events.
  await ctl("start", unit);
  try {
    await ctl("set-property", "--runtime", `${parent}.slice`, "MemoryMax=85%");
    await ctl(
      "set-property",
      "--runtime",
      unit,
      `MemoryMax=${Math.floor(limits.memoryMaxGb * 2 ** 30)}`,
      "MemorySwapMax=0",
      `CPUWeight=${limits.cpuWeight}`,
    );
    const group = await ctl("show", "--property=ControlGroup", "--value", unit);
    if (!group.endsWith(`/${parent}.slice/${unit}`)) throw new Error(`missing control group for ${unit}`);
    const events = join("/sys/fs/cgroup", group, "memory.events");
    readFileSync(events, "utf8");
    return { unit, events };
  } catch (error) {
    warnings.push(await stopSlice(deps.run, unit));
    throw error;
  }
};

export const scopePrefix = (slice: Slice | undefined): string[] =>
  slice
    ? [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--slice=${slice.unit}`,
        "-p",
        "OOMPolicy=continue",
        "--",
      ]
    : [];

/** The kernel ended a process of the lane at its limit. The rest of the lane, usually the agent too, lives on. */
export const memoryKill = (lane: Lane): boolean => {
  if (process.platform !== "linux" || !lane.slice || lane.reason) return false;
  try {
    return /^oom_kill [1-9]\d*$/m.test(readFileSync(lane.slice.events, "utf8"));
  } catch (error) {
    // A concurrent close or a reboot removes the cgroup.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
};
