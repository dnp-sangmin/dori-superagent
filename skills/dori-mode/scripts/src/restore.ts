/**
 * dori restore: after the machine or the terminal runtime went down, open every open lane again with its own command, in its
 * own session. What is alive, or not surely the lane's, is left as it is and named. It sends no text to any session.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AGENT_SESSION_KINDS, formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import { type FlowDeps, openedFor } from "./done-flow.ts";
import { LockHeldError, underLock } from "./heavy-lock.ts";
import { sessionOf, statusOf } from "./registry.ts";
import { openLane } from "./restore-open.ts";
import { agentIn, type Found, planRestore, type RestoreOptions } from "./restore-plan.ts";
import { iso, runtimesOf } from "./run.ts";

/** Lanes opened together: twenty agents starting at once kept every one of them from answering for minutes. */
const BATCH = 3;
const POLL_MS = 2_000;
const CALL_MS = 60_000;
const RUNTIME_TRIES = 30;
const SETTLE_TRIES = 10;
/** An agent gets at least as long to show as `dori launch` gives it. */
const FIRST_CHECK_SECONDS = 20;

export type RestoreDeps = FlowDeps & { readonly launchEnv?: () => Record<string, string> };
type Restored = { readonly exitCode: number; readonly lines: string[] };

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

/**
 * hc counts from the start again after a restart, so a lane's old id is somebody else's terminal by now, or will be as soon
 * as lanes are opened. An id whose terminal is gone or lacks the lane's label is taken off the record before anything is
 * opened: a lane without a terminal is sent nothing, has nothing closed, and is found by no terminal.
 */
const forgetOldIds = async ({ registry, run, clock }: RestoreDeps): Promise<void> => {
  for (const { key } of (await registry.scan()).lanes) {
    const listed = await registry.read(key);
    const ref = listed ? sessionOf(listed) : undefined;
    if (ref?.runtime !== "hc") continue;
    const owner = await openedFor(run, ref).catch(() => key); // no answer changes nothing; the plan names it
    const lane = await registry.read(key);
    if (!lane || statusOf(lane) === "closed" || owner === key) continue;
    // An adopted terminal has whatever label it had: only that it is gone says something.
    if (lane.model === undefined && owner !== undefined) continue;
    const { sessionRef: now, pane: _pane, tab: _tab, ...kept } = lane;
    if (!now || formatRef(now) !== formatRef(ref)) continue;
    const note = `its terminal ${formatRef(ref)} is ${owner === undefined ? "gone" : "not its own any more"}`;
    await registry.write({
      ...kept,
      history: [...(lane.history ?? []), { at: iso(clock), status: statusOf(lane), note }],
    });
  }
};

const restoreHeld = async (deps: RestoreDeps, options: RestoreOptions): Promise<Restored> => {
  const rts = runtimesOf(deps);
  const { clock } = deps;
  if (rts.failure) return { exitCode: 1, lines: [`RESTORE no terminal runtime: ${rts.failure.message}`] };
  // Lanes open where new lanes do, unless that is a host that starts its sessions itself.
  const homeOf = (old?: SessionRef) =>
    AGENT_SESSION_KINDS.has(rts.lane.kind) ? (old ? rts.for(old) : rts.default) : rts.lane;
  // After a boot this can run before the terminal runtime does; nothing below means anything until it answers.
  for (let attempt = 1; ; attempt++) {
    try {
      await homeOf().list();
      break;
    } catch (e) {
      if (attempt >= RUNTIME_TRIES)
        return { exitCode: 1, lines: [`RESTORE ${homeOf().kind} does not answer: ${reasonOf(e)}`] };
      await clock.sleep(POLL_MS);
    }
  }
  if (!options.dryRun) await forgetOldIds(deps);
  let plan = await planRestore(deps, options);
  for (let i = 0; plan.unsettled && i < SETTLE_TRIES; i++) {
    await clock.sleep(POLL_MS);
    plan = await planRestore(deps, options);
  }
  const { lines } = plan;
  const opened: string[] = [];
  const open = async (found: Found): Promise<void> => {
    const { key } = found.lane;
    try {
      const runtime = homeOf(found.ref);
      const ref = await openLane(deps, runtime, found);
      const problem = await notUp(deps, ref);
      // Closed while its agent was starting: a close that had read the old record never saw this terminal.
      const now = await deps.registry.read(key);
      if (now && statusOf(now) === "closed") {
        await runtime.close(ref, "container");
        lines.push(`LEFT ${key}: was closed meanwhile`);
      } else if (problem) lines.push(`LEFT ${key}: ${problem}`);
      else {
        const paused = now && statusOf(now) === "paused";
        if (!paused) opened.push(key);
        lines.push(`OPENED ${key} ${formatRef(ref)}${paused ? ", still paused: dori resume ends that" : ""}`);
      }
    } catch (e) {
      lines.push(`LEFT ${key}: ${reasonOf(e)}`.slice(0, 300));
    }
  };
  for (let i = 0; i < plan.toOpen.length; i += BATCH) await Promise.all(plan.toOpen.slice(i, i + BATCH).map(open));
  if (opened.length > 0)
    lines.push(
      `SAY_GO_ON ${opened.toSorted().join(" ")} (no text was sent; one that does not go on by itself needs a word)`,
    );
  return { exitCode: lines.some((line) => line.startsWith("LEFT ")) ? 1 : 0, lines };
};

/** Why a started agent does not count as up; undefined once it is. One that waits at a prompt keeps its terminal. */
const notUp = async (deps: RestoreDeps, ref: SessionRef): Promise<string | undefined> => {
  const runtime = runtimesOf(deps).for(ref);
  const seconds = Math.max(FIRST_CHECK_SECONDS, deps.config.startupWaitSeconds);
  for (let waited = 0; waited < seconds * 1_000; waited += POLL_MS) {
    const { status } = await agentIn(runtimesOf(deps), ref);
    if (status === "blocked" || status === "error")
      return `is open in ${formatRef(ref)} and ${status}; look at its screen`;
    if (status === "idle" || status === "working" || status === "done") return undefined;
    await deps.clock.sleep(POLL_MS);
  }
  const seen = await runtime.probe(ref);
  const atShell = seen.shellInFront && seen.foreground !== undefined;
  // Closed, or a periodic run would leave one more shell each time.
  if (atShell) await runtime.close(ref, "container");
  return `its agent did not show in ${seconds} s; ${formatRef(ref)} is ${atShell ? "closed, back at the shell" : "left open"}`;
};
