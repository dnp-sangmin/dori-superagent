import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

type Slice = NonNullable<Lane["slice"]>;
export type LaneScope = { readonly slice: Slice; readonly prefix: readonly string[] };
const parent = "dori-lanes";

/** Ends every process of the lane, whatever its parent or session. The answer goes into the close receipt. */
export const stopSlice = async (run: Runner, unit: string): Promise<string> => {
  const r = await run(["systemctl", "--user", "stop", unit], { timeoutMs: 120_000 });
  return r.code === 0 ? `${unit} stopped` : `${unit} not stopped: ${r.err.slice(0, 160)}`;
};

export const startSlice = async (deps: FlowDeps, key: string, warnings: string[]): Promise<LaneScope | undefined> => {
  const limits = deps.config.laneScope;
  if (!limits) return;
  if (process.platform !== "linux" || deps.config.laneRuntime === "omo-host") {
    warnings.push("LANE_SCOPE_WARNING laneScope needs a Linux terminal lane; launching without limits");
    return;
  }
  const probe = await deps.run(
    ["systemd-run", "--user", "--scope", "--quiet", "sh", "-c", "command -v choom || true"],
    {
      timeoutMs: 5000,
    },
  );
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
  try {
    await ctl("start", unit);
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
    const events = join(deps.cgroupRoot ?? "/sys/fs/cgroup", group, "memory.events");
    readFileSync(events, "utf8");
    return { slice: { unit, events }, prefix: scopePrefix(unit, !!probe.out) };
  } catch (error) {
    throw new Error(`${String(error)}; ${await stopSlice(deps.run, unit)}`, { cause: error });
  }
};

const scopePrefix = (unit: string, choom: boolean): string[] => [
  "systemd-run",
  "--user",
  "--scope",
  "--quiet",
  "--collect",
  `--slice=${unit}`,
  "-p",
  "OOMPolicy=continue",
  "--",
  // Prefer lane processes over the terminal server under shared pressure.
  ...(choom ? ["choom", "-n", "500", "--"] : []),
];

/** oom_kill counts victims even when the kernel ran out of memory outside the lane. */
export const memoryKill = (lane: Lane): Lane["reason"] => {
  if (process.platform !== "linux" || !lane.slice || lane.reason) return;
  try {
    const events = readFileSync(lane.slice.events, "utf8");
    if (!/^oom_kill [1-9]\d*$/m.test(events)) return;
    return /^oom [1-9]\d*$/m.test(events) ? "memory limit" : "shared memory limit";
  } catch (error) {
    // A concurrent close or a reboot removes the cgroup.
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENODEV")) return;
    throw error;
  }
};
