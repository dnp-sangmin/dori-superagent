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

/** What the lead is told of a run's lines. */
export const leadNews = (
  lines: readonly string[],
): { readonly back: number; readonly trouble: number; readonly text: string } => {
  const trouble = lines.filter((l) => !/^(LIVE|SKIPPED|WOKEN|REOPENED) /.test(l));
  const back = lines.filter((l) => /^(WOKEN|REOPENED) /.test(l)).length;
  const asleep = lines.filter((l) => l.startsWith("REOPENED ")).map((l) => l.split(" ")[1]);
  const waits = asleep.length ? ` Not woken, because paused or waiting: ${asleep.join(", ")}.` : "";
  const names = trouble.length ? `: ${trouble.map((l) => l.split(" ", 2).join(" ")).join(", ")}` : "";
  const text = `[DORI] (restore) ${back} lanes are back in their own sessions, ${trouble.length} need a look${names}.${waits} Run dori boot before you go on.`;
  return { back, trouble: trouble.length, text };
};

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
  /** The trouble the lead was last told: a periodic run that finds the same again stays quiet. */
  get told(): string | undefined {
    return this.kept.told;
  }
  set told(text: string | undefined) {
    if (text === undefined) delete this.kept.told;
    else this.kept.told = text;
    this.save();
  }
  private save(): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.kept, null, 1));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
