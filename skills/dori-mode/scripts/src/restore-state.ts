/** What dori restore keeps and reads of the machine: this boot's id, its CPU pressure, and the steps already taken. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { Runner } from "./run.ts";

/** Above this share of time with a task waiting for CPU (Linux PSI, 10 s average) the machine is busy. */
const BUSY_PERCENT = 60;

/** What this boot already did for a lane. `waking` is written before the text is sent, `woken` after. */
type Step = { readonly opened: string; readonly waking?: string; readonly woken?: string };
type Kept = { readonly lanes: Record<string, Step>; told?: string };

export const readCpuPressure = (): string | undefined => {
  try {
    return readFileSync("/proc/pressure/cpu", "utf8");
  } catch {
    return undefined;
  }
};

export const systemBootId = async (run: Runner): Promise<string> => {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const id = (await run(["sysctl", "-n", "kern.bootsessionuuid"])).out.trim();
  if (!/^[0-9A-Fa-f-]{36}$/.test(id)) throw new Error("this system does not name its boot");
  return id;
};

export const busy = (pressure: string | undefined): boolean =>
  Number(/^some avg10=([\d.]+)/m.exec(pressure ?? "")?.[1] ?? 0) > BUSY_PERCENT;

export class Journal {
  private readonly path: string;
  private readonly kept: Kept;
  constructor(stateDir: string, bootId: string) {
    this.path = join(stateDir, "restore", `${bootId}.json`);
    try {
      this.kept = JSON.parse(readFileSync(this.path, "utf8")) as Kept;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      this.kept = { lanes: {} };
    }
  }
  /** The step for the session this run or an earlier one of this boot opened; a session opened any other way has none. */
  of(key: string, ref: SessionRef): Step | undefined {
    const step = this.kept.lanes[key];
    return step?.opened === formatRef(ref) ? step : undefined;
  }
  set(key: string, step: Step): void {
    this.kept.lanes[key] = step;
    this.save();
  }
  /** True once for each new text of this boot: a periodic run that finds the same trouble again stays quiet. */
  firstTold(text: string): boolean {
    if (this.kept.told === text) return false;
    this.kept.told = text;
    this.save();
    return true;
  }
  private save(): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.kept, null, 1));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
