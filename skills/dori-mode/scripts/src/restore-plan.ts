/** What dori restore has to do, read from the registry, the terminals and the process table. It changes nothing. */
import { AGENT_SESSION_KINDS, formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneSession, sessionNamesLane } from "./goal-record.ts";
import { type Lane, sessionOf, statusOf } from "./registry.ts";
import type { Journal } from "./restore-state.ts";
import type { ChosenRuntimes } from "./run.ts";
import { type Proc, procTable, resolveSession } from "./session-id.ts";
import { statusLookup } from "./sessions.ts";

/** The lane's omo wherever it runs: opening its session a second time would let two agents write one conversation. */
const runsAs = (table: readonly Proc[], lane: Lane, session: string | undefined): Proc | undefined =>
  table.find(
    (p) =>
      (session !== undefined && p.cmd.includes(session)) || p.cmd.includes(`You are the ${lane.key} lane; report as`),
  );

/**
 * omo with nothing but a session: how herdr brings an agent back after its server restarts. Such a lane runs without its
 * model, its permission flags, its extensions and its environment, so it is not the lane that was opened.
 */
export const isBare = (table: readonly Proc[], pid: number | undefined): boolean =>
  /(?:^|\/)omo --session \S+$/.test(table.find((p) => p.pid === pid)?.cmd.trim() ?? "");

/** `ref` is where the lane was (to open) or is (to wake). */
export type Found = { readonly lane: Lane; readonly ref: SessionRef; readonly session: string };
export type Plan = {
  readonly toOpen: Found[];
  readonly toWake: Found[];
  readonly lines: string[];
  readonly failed: boolean;
};

export const planRestore = async (
  deps: FlowDeps,
  rts: ChosenRuntimes,
  journal: Journal,
  dryRun: boolean,
): Promise<Plan> => {
  const { config } = deps;
  const lines: string[] = [];
  let failed = false;
  const fail = (line: string): void => {
    failed = true;
    lines.push(line);
  };
  const { lanes, unreadable } = await deps.registry.scan();
  for (const path of unreadable) fail(`UNREADABLE ${path}`);
  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
  const table = await procTable(deps.run);
  /**
   * The session to reopen. A recorded id can be a guess by start time that belongs to a lane started in the same second,
   * so it counts when a process proved it or its first message names this lane, and never when two lanes hold it.
   */
  const sessionFor = (lane: Lane): string | undefined => {
    const recorded = lane.session || undefined;
    const shared = lanes.some((l) => l.key !== lane.key && statusOf(l) !== "closed" && l.session === recorded);
    const proved = lane.sessionVia === "argv" || lane.sessionVia === "child-env";
    if (recorded && ((proved && !shared) || sessionNamesLane(config.sessionsDir, cwdOf(lane), recorded, lane.key)))
      return recorded;
    const named = laneSession(config.sessionsDir, cwdOf(lane), lane.key, Date.parse(lane.openedAt));
    return named ?? (shared ? undefined : recorded);
  };
  const resolveIn = (ref: SessionRef, lane: Lane) =>
    resolveSession(ref, cwdOf(lane), table, { run: deps.run, rts, sessionsDir: config.sessionsDir });
  const toOpen: Found[] = [];
  const toWake: Found[] = [];
  for (const lane of lanes.sort((a, b) => a.key.localeCompare(b.key))) {
    const status = statusOf(lane);
    const old = sessionOf(lane);
    if (status === "closed") continue;
    if (status === "done-claimed" || status === "verified-done") {
      lines.push(`SKIPPED ${lane.key} is ${status}`);
      continue;
    }
    if (!old || AGENT_SESSION_KINDS.has(old.runtime)) {
      lines.push(`SKIPPED ${lane.key} ${old ? `lives in ${old.runtime}, which keeps its sessions` : "has no session"}`);
      continue;
    }
    const session = sessionFor(lane);
    const { status: agent, error } = await statusLookup(rts, old);
    if (error && old.runtime === rts.lane.kind) {
      fail(`UNREADABLE ${lane.key} ${formatRef(old)}: ${error}`.slice(0, 300));
      continue;
    }
    const hit = await resolveIn(old, lane);
    if (session && hit.id === session && isBare(table, hit.pid)) {
      if (agent === "working")
        fail(
          `BARE ${lane.key} ${formatRef(old)} was reopened by ${old.runtime} without the lane's flags and is working; left alone`,
        );
      else if (dryRun)
        lines.push(`WOULD_OPEN ${lane.key} session=${session} in place of the bare omo in ${formatRef(old)}`);
      else toOpen.push({ lane, ref: old, session });
      continue;
    }
    if (agent !== undefined) {
      const proved = hit.via === "argv" || hit.via === "child-env";
      const theirs =
        !session ||
        !proved ||
        hit.id === session ||
        sessionNamesLane(config.sessionsDir, cwdOf(lane), hit.id, lane.key);
      if (theirs) {
        const step = session ? journal.of(lane.key, old) : undefined;
        if (session && step && !step.woken) toWake.push({ lane, ref: old, session });
        else lines.push(`LIVE ${lane.key} ${formatRef(old)}`);
        continue;
      }
      // A runtime that starts afresh gives an old id to a new terminal: the lead's, or another lane's.
      if (old.id !== config.leadPane && !lanes.some((l) => l.key !== lane.key && l.session === hit.id)) {
        fail(`MISMATCH ${lane.key} ${formatRef(old)} runs session ${hit.id}, the registry has ${session}; left alone`);
        continue;
      }
    }
    // In its own terminal but not shown by the runtime yet: a run of this boot was cut off while it started.
    if (session && hit.id === session && hit.pid !== undefined) {
      const step = journal.of(lane.key, old);
      if (step && !step.woken && !dryRun) toWake.push({ lane, ref: old, session });
      else fail(`NOT_SHOWN ${lane.key} runs as pid ${hit.pid} in ${formatRef(old)}, which shows no agent; left alone`);
      continue;
    }
    const elsewhere = runsAs(table, lane, session);
    if (elsewhere)
      fail(`ELSEWHERE ${lane.key} still runs as pid ${elsewhere.pid}, not in ${formatRef(old)}; left alone`);
    else if (!session)
      fail(
        `NO_SESSION ${lane.key} has no session of its own on record and none in its folder names it; reopen it by hand`,
      );
    else if (dryRun) lines.push(`WOULD_OPEN ${lane.key} session=${session}`);
    else toOpen.push({ lane, ref: old, session });
  }
  return { toOpen, toWake, lines, failed };
};
