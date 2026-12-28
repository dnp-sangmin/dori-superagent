/** What dori restore keeps and reads of the machine: this boot's id, its CPU pressure, and the steps already taken. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { Runner } from "./run.ts";

/** Above this share of time with a task waiting for CPU (Linux PSI, 10 s average) the machine is busy. */
const BUSY_PERCENT = 60;

/** What this boot already did for a lane. `waking` is written before the text is sent, `woken` after. */
type Step = {
  readonly opened: string;
  /** Names this reopening in its wake text. */ readonly mark: string;
  readonly waking?: string;
  readonly woken?: string;
};
type Kept = { readonly lanes: Record<string, Step>; told?: string; owed?: string; idless?: string[] };

export const readCpuPressure = (): string | undefined => {
  try {
    return readFileSync("/proc/pressure/cpu", "utf8");
  } catch {
    return undefined;
  }
};

export const systemBootId = async (run: Runner): Promise<string> => {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const id = (await run(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"])).out.trim();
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
  /** The terminal this boot last made for a lane, wherever the registry says the lane is. */
  last(key: string): string | undefined {
    return this.kept.lanes[key]?.opened;
  }
  set(key: string, step: Step): void {
    this.kept.lanes[key] = step;
    this.save();
  }
  /** The trouble the lead was last told: a periodic run that finds the same again stays quiet. */
  get told(): string | undefined {
    return this.kept.told;
  }
  set told(text: string | undefined) {
    this.keep("told", text);
  }
  /** What the lead was not up to hear. */
  get owed(): string | undefined {
    return this.kept.owed;
  }
  set owed(text: string | undefined) {
    this.keep("owed", text);
  }
  /** Lanes that may have an old terminal id of the lead, until the lead has heard to tell them the one of today. */
  get idless(): readonly string[] {
    return this.kept.idless ?? [];
  }
  set idless(keys: readonly string[]) {
    if (keys.join() === this.idless.join()) return;
    this.kept.idless = [...keys];
    this.save();
  }
  private keep(name: "told" | "owed", text: string | undefined): void {
    if (this.kept[name] === text) return;
    if (text === undefined) delete this.kept[name];
    else this.kept[name] = text;
    this.save();
  }
  private save(): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.kept, null, 1));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
