import { scopeIn } from "./lane-scope.ts";
import type { Runner } from "./run.ts";

/**
 * What Dori starts beside the lanes. Without a limit of its own such a command fills the machine, and the kernel ends
 * lanes that did nothing. The lead and the terminal server stay outside.
 */
export const WORK_SLICE = "dori-work.slice";

/** The lanes together get 85%; this and that leave the lead the rest. */
export const limitWork = async (run: Runner): Promise<void> => {
  const r = await run(["systemctl", "--user", "set-property", WORK_SLICE, "MemoryMax=10%"], { timeoutMs: 5000 });
  if (r.code !== 0) throw new Error(`cannot limit ${WORK_SLICE}: ${r.err}`);
};

/** The argv that runs a command there; empty in a lane, whose own limit already holds it. */
export const workPrefix = async (
  run: Runner,
  cgroup: string,
  warn: (line: string) => void,
): Promise<readonly string[]> => {
  if (cgroup.includes("/dori-lanes.slice/")) return [];
  const prefix = await scopeIn(run, WORK_SLICE);
  if (!prefix) {
    warn("LANE_SCOPE_WARNING systemd user scopes unavailable; running without a limit");
    return [];
  }
  await limitWork(run);
  return prefix;
};
