/**
 * dori restore: after the machine or the terminal runtime went down, reopen every open lane in its own session and wake
 * it once. Run by hand, by a login unit and by a periodic health check alike: a second run opens and sends nothing new.
 */
import { resolve } from "node:path";

import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import { configPath, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { goalStatus, sessionHolds } from "./goal-record.ts";
import { quoteForPane } from "./launch-footer.ts";
import { resumeGoal } from "./pause.ts";
import { type Lane, sessionFields, statusOf } from "./registry.ts";
import { type Found, isBare, planRestore } from "./restore-plan.ts";
import { busy, Journal } from "./restore-state.ts";
import { iso, runtimesOf } from "./run.ts";
import { procTable, resolveSession } from "./session-id.ts";
import { sendVerified, statusLookup } from "./sessions.ts";
import { laneLaunchEnv } from "./slack-token.ts";

/** Lanes opened together: twenty agents starting at once kept every one of them from answering for minutes. */
const BATCH = 3;
const POLL_MS = 2_000;
const RUNTIME_TRIES = 30;
const EXIT_TRIES = 15;
/** How many polls a batch waits, at most, for a busy machine. */
const BUSY_TRIES = 60;

export type RestoreDeps = FlowDeps & {
  /** Names this boot: the steps of an earlier boot say nothing about this one. */
  readonly bootId: () => Promise<string>;
  /** `/proc/pressure/cpu`, or undefined where the system has none. */
  readonly cpuPressure: () => string | undefined;
  readonly launchEnv?: () => Record<string, string>;
};

export const restoreLanes = async (
  deps: RestoreDeps,
  options: { readonly dryRun?: boolean } = {},
): Promise<{ readonly exitCode: number; readonly lines: string[] }> => {
  const rts = runtimesOf(deps);
  const { config, clock, registry } = deps;

  // After a boot this can run before the terminal runtime does; nothing below means anything until it answers.
  for (let attempt = 1; ; attempt++) {
    try {
      await rts.lane.list();
      break;
    } catch (e) {
      if (attempt >= RUNTIME_TRIES)
        return {
          exitCode: 1,
          lines: [`RESTORE ${rts.lane.kind} does not answer: ${e instanceof Error ? e.message : String(e)}`],
        };
      await clock.sleep(POLL_MS);
    }
  }
  const boot = await deps.bootId();
  const mark = `restore ${boot.slice(0, 8)}`;
  const journal = new Journal(config.stateDir, boot);
  const plan = await planRestore(deps, rts, journal, options.dryRun ?? false);
  const lines = plan.lines;
  let failed = plan.failed;
  const fail = (line: string): void => {
    failed = true;
    lines.push(line);
  };
  if (options.dryRun) return { exitCode: failed ? 1 : 0, lines };

  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
  /**
   * herdr keeps pane ids over a restart and brings the agents back one after another. So the lane's old pane is closed
   * before its session is opened, whether the bare omo is in it already or only a shell. Other runtimes hand old ids out
   * again, so there an old id proves nothing and is not touched.
   */
  const clearOld = async ({ lane, ref: old, session }: Found): Promise<void> => {
    const others = (await registry.open()).some(
      (l) => l.key !== lane.key && l.sessionRef && formatRef(l.sessionRef) === formatRef(old),
    );
    if (old.runtime !== "herdr" || old.id === config.leadPane || others) return;
    const seen = await rts.for(old).probe(old);
    if (seen.status === "gone") return;
    const table = await procTable(deps.run);
    const hit = await resolveSession(old, cwdOf(lane), table, { run: deps.run, rts, sessionsDir: config.sessionsDir });
    const bare = hit.id === session && isBare(table, hit.pid);
    if (!bare && !seen.shellInFront) throw new Error(`something else runs in ${formatRef(old)}; look at it by hand`);
    await rts.for(old).close(old);
    if (!bare) return;
    for (let i = 0; i < EXIT_TRIES; i++) {
      if (!(await procTable(deps.run)).some((p) => p.pid === hit.pid)) return;
      await clock.sleep(POLL_MS);
    }
    throw new Error(`pid ${hit.pid} still holds the session after its pane was closed`);
  };
  const open = async (found: Found): Promise<Found> => {
    const { lane, session } = found;
    const model = lane.model ?? config.defaultModel;
    const env = {
      ...(deps.launchEnv ?? (() => laneLaunchEnv(process.env, configPath())))(),
      DORI_STATE_DIR: resolve(config.stateDir),
    };
    const spec = { name: lane.key, role: "lane", container: "tab", cwd: cwdOf(lane), env, model } as const;
    const ref = await rts.lane.create(config.laneWorkspace ? { ...spec, group: config.laneWorkspace } : spec);
    try {
      await clearOld(found);
    } catch (e) {
      await rts.lane.close(ref, "container");
      throw e;
    }
    // Written down before the agent starts: a run cut off here finds the lane in its new session, not a second one.
    const { tab: _tab, ...kept } = lane;
    const moved: Lane = {
      ...kept,
      ...sessionFields(ref),
      session,
      history: [
        ...(lane.history ?? []),
        { at: iso(clock), status: statusOf(lane), note: `reopened in ${formatRef(ref)}` },
      ],
    };
    await registry.write(moved);
    journal.set(lane.key, { opened: formatRef(ref) });
    const argv = [
      ...fill(
        config.agentCommand.filter((part) => part !== "{prompt}"),
        { model },
      ),
      "--session",
      session,
    ];
    await rts.lane.start(ref, argv.map(quoteForPane).join(" "));
    return { lane: moved, ref, session };
  };
  const isUp = async ({ ref }: Found): Promise<boolean> => {
    const tries = Math.ceil((config.startupWaitSeconds * 1_000) / POLL_MS);
    for (let i = 0; i < tries; i++) {
      const { status } = await statusLookup(rts, ref);
      if (status === "idle" || status === "working" || status === "done") return true;
      await clock.sleep(POLL_MS);
    }
    return false;
  };
  const wake = async ({ lane, ref, session }: Found): Promise<void> => {
    const at = formatRef(ref);
    const step = journal.of(lane.key, ref) ?? { opened: at };
    if (statusOf(lane) === "paused") {
      journal.set(lane.key, { ...step, woken: "paused" });
      lines.push(`REOPENED ${lane.key} ${at} paused, so not woken`);
      return;
    }
    // Cut off between the send and its receipt: the session itself says whether the text arrived.
    if (step.waking && sessionHolds(config.sessionsDir, cwdOf(lane), session, mark)) {
      journal.set(lane.key, { ...step, woken: iso(clock) });
      lines.push(`WOKEN ${lane.key} ${at} by an earlier run`);
      return;
    }
    // Nothing but this command reopens a goal that was paused or blocked when the machine went down.
    const goal = goalStatus(config.sessionsDir, cwdOf(lane), session);
    if ((goal === "paused" || goal === "blocked") && !(await resumeGoal(deps, ref)))
      lines.push(`GOAL ${lane.key} is ${goal} and did not resume`);
    journal.set(lane.key, { ...step, waking: iso(clock) });
    const text = `[LEAD] (${mark}) This machine or your terminal went down, and your session was reopened in ${ref.id}. Whatever you had running has ended: look at your monitors and background jobs, start again the ones you still need, then go on from your last step. Files in the temp folder may be gone.`;
    if ((await sendVerified(rts, clock, ref, text)) === "failed") {
      journal.set(lane.key, step);
      fail(`NOT_WOKEN ${lane.key} ${at} refused the text; run dori restore again`);
      return;
    }
    journal.set(lane.key, { ...step, waking: iso(clock), woken: iso(clock) });
    lines.push(`WOKEN ${lane.key} ${at}`);
  };

  /** The lead hears once what came back and what did not; a run that found every lane in place says nothing. */
  const tellLead = async (): Promise<void> => {
    const trouble = lines.filter((l) => !/^(LIVE|SKIPPED|WOKEN|REOPENED) /.test(l));
    const back = lines.filter((l) => /^(WOKEN|REOPENED) /.test(l)).length;
    if (!config.leadPane || (back === 0 && trouble.length === 0)) return;
    const text = `[DORI] (${mark}) ${back} lanes are back in their own sessions, ${trouble.length} need a look${trouble.length ? `: ${trouble.map((l) => l.split(" ", 2).join(" ")).join(", ")}` : ""}. Run dori boot before you go on.`;
    if (!journal.firstTold(text)) return;
    const lead: SessionRef = { runtime: rts.lead.kind, id: config.leadPane };
    if ((await sendVerified(rts, clock, lead, text)) === "failed")
      lines.push(`LEAD_NOT_TOLD ${formatRef(lead)} runs no agent`);
  };

  /** One lane's trouble is a line of the report; the others go on. */
  const bringBack = async (found: Found, start: (found: Found) => Promise<Found>): Promise<void> => {
    try {
      const up = await start(found);
      if (await isUp(up)) await wake(up);
      else fail(`NOT_UP ${up.lane.key} ${formatRef(up.ref)} shows no agent after ${config.startupWaitSeconds} s`);
    } catch (e) {
      fail(`FAILED ${found.lane.key} ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  };

  for (const found of plan.toWake) await bringBack(found, async (same) => same);
  for (let i = 0; i < plan.toOpen.length; i += BATCH) {
    for (let t = 0; t < BUSY_TRIES && busy(deps.cpuPressure()); t++) await clock.sleep(POLL_MS);
    await Promise.all(plan.toOpen.slice(i, i + BATCH).map((found) => bringBack(found, open)));
  }
  await tellLead();
  return { exitCode: failed ? 1 : 0, lines };
};
