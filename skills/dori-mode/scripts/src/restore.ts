/**
 * dori restore: after the machine or the terminal runtime went down, reopen every open lane in its own session and wake
 * it once. Run by hand, by a login unit and by a periodic health check alike: a second run opens and sends nothing new.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AGENT_SESSION_KINDS, formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { goalStatus, sessionHolds } from "./goal-record.ts";
import { giveUpIds } from "./hc-labels.ts";
import { LockHeldError, underLock } from "./heavy-lock.ts";
import { resumeGoal } from "./pause.ts";
import { type Lane, statusOf } from "./registry.ts";
import { dropEmpty } from "./restore-clear.ts";
import { current, type Opening, openLane } from "./restore-open.ts";
import { type Found, type Placed, planRestore, processes, type RestoreOptions } from "./restore-plan.ts";
import { tellLead } from "./restore-lead.ts";
import { busy, Journal } from "./restore-state.ts";
import { waitingFor, wakeText } from "./restore-wake.ts";
import { iso, runtimesOf } from "./run.ts";
import { sendVerified, statusLookup } from "./sessions.ts";

/** Lanes opened together: twenty agents starting at once kept every one of them from answering for minutes. */
const BATCH = 3;
const POLL_MS = 2_000;
const SETTLED: ReadonlySet<string> = new Set(["idle", "working", "done", "blocked", "error"]);
const CALL_MS = 60_000;
const RUNTIME_TRIES = 30;
/** An agent gets at least as long to show as `dori launch` gives it. */
const FIRST_CHECK_SECONDS = 20;
const ARRIVE_TRIES = 10;
const SETTLE_TRIES = 10;
/** How many polls one run waits, over all its batches, for a busy machine: two minutes. */
const BUSY_TRIES = 60;

export type RestoreDeps = FlowDeps & {
  /** Names this boot: the steps of an earlier boot say nothing about this one. */
  readonly bootId: () => Promise<string>;
  /** `/proc/pressure/cpu`, or undefined where the system has none. */
  readonly cpuPressure: () => string | undefined;
  readonly launchEnv?: () => Record<string, string>;
};

type Restored = { readonly exitCode: number; readonly lines: string[] };

/** One run at a time in a home: two would each open the lanes they both saw down. */
export const restoreLanes = async (deps: RestoreDeps, options: RestoreOptions = {}): Promise<Restored> => {
  // Right after a boot a call can hang; without an end to it the lock would be held, and every later run refused.
  const limited: RestoreDeps = { ...deps, run: (argv, opts) => deps.run(argv, { timeoutMs: CALL_MS, ...opts }) };
  if (options.dryRun) return restoreHeld(limited, options);
  const dir = join(deps.config.stateDir, "restore");
  mkdirSync(dir, { recursive: true });
  try {
    return await underLock(dir, () => restoreHeld(limited, options), undefined, false);
  } catch (e) {
    if (!(e instanceof LockHeldError)) throw e;
    return { exitCode: 1, lines: ["RUNNING another dori restore is at work in this home"] };
  }
};

const restoreHeld = async (deps: RestoreDeps, options: RestoreOptions): Promise<Restored> => {
  const rts = runtimesOf(deps);
  const { config, clock, registry } = deps;
  /** Where a lane is reopened: where new lanes open, unless that is a host that starts its sessions itself. */
  const homeOf = (old?: SessionRef) => {
    if (!AGENT_SESSION_KINDS.has(rts.lane.kind)) return rts.lane;
    return old ? rts.for(old) : rts.default;
  };

  if (rts.failure) return { exitCode: 1, lines: [`RESTORE no terminal runtime: ${rts.failure.message}`] };
  let boot: string;
  try {
    await processes(deps.run);
    boot = await deps.bootId();
  } catch (e) {
    return { exitCode: 1, lines: [`RESTORE ${e instanceof Error ? e.message : String(e)}`] };
  }
  // After a boot this can run before the terminal runtime does; nothing below means anything until it answers.
  for (let attempt = 1; ; attempt++) {
    try {
      await homeOf().list();
      break;
    } catch (e) {
      if (attempt >= RUNTIME_TRIES)
        return {
          exitCode: 1,
          lines: [`RESTORE ${homeOf().kind} does not answer: ${e instanceof Error ? e.message : String(e)}`],
        };
      await clock.sleep(POLL_MS);
    }
  }
  const journal = new Journal(config.stateDir, boot);
  let plan = await planRestore(deps, rts, journal, options);
  for (let i = 0; plan.unsettled && i < SETTLE_TRIES; i++) {
    await clock.sleep(POLL_MS);
    plan = await planRestore(deps, rts, journal, options);
  }
  const lines = plan.lines;
  let failed = plan.failed;
  const fail = (line: string): void => {
    failed = true;
    lines.push(line);
  };
  if (options.dryRun) return { exitCode: failed ? 1 : 0, lines };

  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
  const opening: Opening = { deps, rts, journal, boot, homeOf };
  const startupSeconds = Math.max(FIRST_CHECK_SECONDS, config.startupWaitSeconds);
  /** The status its agent settled on; undefined when none showed in time. `blocked` is an agent too: it waits at a prompt. */
  const settled = async ({ ref }: Placed): Promise<string | undefined> => {
    const tries = Math.ceil((startupSeconds * 1_000) / POLL_MS);
    for (let i = 0; i < tries; i++) {
      const { status } = await statusLookup(rts, ref);
      if (status !== undefined && SETTLED.has(status)) return status;
      await clock.sleep(POLL_MS);
    }
    return undefined;
  };
  const wake = async (found: Placed): Promise<void> => {
    const { ref, session } = found;
    const lane = await current(registry, found);
    const at = formatRef(ref);
    const step = journal.of(lane.key, ref);
    if (!step) throw new Error("has no step of this boot");
    const arrived = (): boolean => sessionHolds(config.sessionsDir, cwdOf(lane), session, step.mark);
    const woken = (how = ""): void => {
      journal.set(lane.key, { ...step, woken: iso(clock) });
      lines.push(`WOKEN ${lane.key} ${at}${how}`);
    };
    const waits = statusOf(lane) === "paused" ? "paused" : waitingFor(deps, lane, session);
    if (waits) {
      journal.set(lane.key, { ...step, woken: waits });
      lines.push(`REOPENED ${lane.key} ${at} ${waits}, so not woken`);
      return;
    }
    // Sent before without a receipt: the session itself says whether it arrived, and a working agent may still hold it.
    if (step.waking) {
      if (arrived()) return woken(" by an earlier run");
      if ((await rts.for(ref).probe(ref)).status === "working")
        return fail(`NOT_CONFIRMED ${lane.key} ${at} was sent the text and is working; not sent again`);
    }
    // Nothing but this command reopens a goal that was paused or blocked when the machine went down.
    const goal = goalStatus(config.sessionsDir, cwdOf(lane), session);
    if ((goal === "paused" || goal === "blocked") && !(await resumeGoal(deps, ref)))
      return fail(`GOAL ${lane.key} is ${goal} and did not resume; not woken, the next dori restore tries again`);
    const text = await wakeText(deps, rts, { ...found, lane }, journal, step.mark);
    journal.set(lane.key, { ...step, waking: iso(clock) });
    const sent = await sendVerified(rts, clock, ref, text);
    if (sent === "failed") {
      journal.set(lane.key, step);
      return fail(`NOT_WOKEN ${lane.key} ${at} refused the text; run dori restore again`);
    }
    for (let i = 0; sent === "unconfirmed" && !arrived(); i++) {
      if (i >= ARRIVE_TRIES)
        return fail(`NOT_CONFIRMED ${lane.key} ${at} was sent the text, but its session does not show it yet`);
      await clock.sleep(POLL_MS);
    }
    woken();
  };

  /** One lane's trouble is a line of the report; the others go on. */
  const bringBack = async <F extends Found>(found: F, start: (found: F) => Promise<Placed>): Promise<void> => {
    try {
      const up = await start(found);
      const status = await settled(up);
      if (status === "blocked" || status === "error")
        return fail(`NOT_WOKEN ${up.lane.key} ${formatRef(up.ref)} is open and ${status}; look at its screen`);
      if (status === undefined)
        return fail(
          `NOT_UP ${up.lane.key} ${formatRef(up.ref)} shows no agent after ${startupSeconds} s; ${await dropEmpty(rts, up.ref)}`,
        );
      const now = await registry.read(up.lane.key);
      // Closed while its agent was starting: a close that had read the old record never saw this terminal.
      if (now && statusOf(now) === "closed") await rts.for(up.ref).close(up.ref, "container");
      await wake(up);
    } catch (e) {
      fail(`FAILED ${found.lane.key} ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  };

  for (const found of plan.toWake) await bringBack(found, async (same) => same);
  let busyWaits = 0;
  for (let i = 0; i < plan.toOpen.length; i += BATCH) {
    for (; busyWaits < BUSY_TRIES && busy(deps.cpuPressure()); busyWaits++) await clock.sleep(POLL_MS);
    await Promise.all(
      plan.toOpen.slice(i, i + BATCH).map((found) => bringBack(found, (one) => openLane(opening, one))),
    );
  }
  await giveUpIds(deps);
  await tellLead(deps, rts, journal, lines);
  return { exitCode: failed ? 1 : 0, lines };
};
