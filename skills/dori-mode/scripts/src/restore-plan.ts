/** What dori restore has to do, read from the registry, the terminals and the process table. It changes nothing. */
import { AGENT_SESSION_KINDS, formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneSession, sessionElsewhere, sessionNamesLane } from "./goal-record.ts";
import { otherHolder } from "./hc-labels.ts";
import { type Lane, RESERVED_LANE_KEY, sessionOf, statusOf } from "./registry.ts";
import type { Journal } from "./restore-state.ts";
import type { ChosenRuntimes } from "./run.ts";
import { AGENT, descendants, type Proc, procTable, resolveSession, type SessionHit } from "./session-id.ts";
import { statusLookup } from "./sessions.ts";

/** Every process of the machine. An empty answer is a failed one: it would read as "nothing runs", and every session as free. */
export const processes = async (run: FlowDeps["run"]): Promise<Proc[]> => {
  const table = await procTable(run);
  if (table.length === 0) throw new Error("ps lists no process");
  return table;
};

/** The process that is this lane's agent, or holds its session, wherever it runs; `except` leaves out one agent and its children. */
export const runningAs = (
  table: readonly Proc[],
  lane: Lane,
  session: string | undefined,
  except?: number,
): Proc | undefined => {
  const own = except === undefined ? [] : [except, ...descendants(table, except).map((p) => p.pid)];
  return table.find((p) => !own.includes(p.pid) && names(p.cmd, lane, session));
};

/** False when a runtime is not on this machine at all: then none of its lanes can still run in it. */
export const installed = async (deps: Pick<FlowDeps, "run">, ref: SessionRef): Promise<boolean> =>
  (await deps.run([ref.runtime, "--version"])).code !== 127;

/** An agent with the lane's session or launch prompt. A monitor or a jq that only reads the session's file is not one. */
const names = (cmd: string, lane: Lane, session: string | undefined): boolean =>
  AGENT.test(cmd) &&
  ((session !== undefined && new RegExp(`--session .*${session}`).test(cmd)) ||
    cmd.includes(`You are the ${lane.key} lane; report as`));

/**
 * How herdr itself brings an agent back after its server restarts: omo with nothing but the path of its session file.
 * Such a lane runs without its model, permission flags, extensions and environment, so it is not the lane that was
 * opened. dori gives the id, not a path, so an agentCommand without flags does not look like this.
 */
export const isBare = (ref: SessionRef, table: readonly Proc[], pid: number | undefined): boolean =>
  ref.runtime === "herdr" &&
  /(?:^|\/)omo --session .+\.jsonl$/.test(table.find((p) => p.pid === pid)?.cmd.trim() ?? "");

const LAUNCHING_MS = 3 * 60_000;

/** An agent between turns, by the runtime's own word. Anything else may be a turn, and is not closed. */
export const CLOSABLE: ReadonlySet<string> = new Set(["idle", "done"]);

/** `ref` is where the lane was (to open) or is (to wake). A done lane whose id went to another lane has none. */
export type Found = { readonly lane: Lane; readonly ref?: SessionRef; readonly session: string };
export type Placed = Found & { readonly ref: SessionRef };
export type Plan = {
  readonly toOpen: Found[];
  readonly toWake: Placed[];
  readonly lines: string[];
  readonly failed: boolean;
  /** A terminal names an agent that has no process, and what is in front there cannot be read yet: worth another look. */
  readonly unsettled: boolean;
};

/** `dryRun` names what would be done. `paused` opens paused lanes without an agent too. */
export type RestoreOptions = { readonly dryRun?: boolean; readonly paused?: boolean };

/** Before a session was read out of its file's path, sync wrote the path down. */
const recordedId = ({ session }: Lane): string | undefined =>
  (/_([0-9a-f-]{36})\.jsonl$/.exec(session ?? "")?.[1] ?? session) || undefined;

export const planRestore = async (
  deps: FlowDeps,
  rts: ChosenRuntimes,
  journal: Journal,
  { dryRun = false, paused = false }: RestoreOptions,
): Promise<Plan> => {
  const { config } = deps;
  const lines: string[] = [];
  let failed = false;
  let unsettled = false;
  const fail = (line: string): void => {
    failed = true;
    lines.push(line);
  };
  const { lanes, unreadable } = await deps.registry.scan();
  for (const path of unreadable) fail(`UNREADABLE ${path}`);
  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
  const table = await processes(deps.run);
  /**
   * The session to reopen. A recorded id can be a guess by start time that belongs to a lane started in the same second,
   * so it counts when a process proved it or its first message names this lane, and never when two lanes hold it.
   */
  const sessionFor = (lane: Lane): string | undefined => {
    const recorded = recordedId(lane);
    const shared = lanes.some((l) => l.key !== lane.key && statusOf(l) !== "closed" && recordedId(l) === recorded);
    const proved = lane.sessionVia === "argv" || lane.sessionVia === "child-env";
    if (recorded && ((proved && !shared) || sessionNamesLane(config.sessionsDir, cwdOf(lane), recorded, lane.key)))
      return recorded;
    const named = laneSession(config.sessionsDir, cwdOf(lane), lane.key, Date.parse(lane.openedAt));
    return named ?? (shared || lane.sessionVia === "start-time" ? undefined : recorded);
  };
  const resolveIn = (ref: SessionRef, lane: Lane) =>
    resolveSession(ref, cwdOf(lane), table, { run: deps.run, rts, sessionsDir: config.sessionsDir });
  const toOpen: Found[] = [];
  const toWake: Placed[] = [];
  /** An agent this boot opened and has not woken yet; false when there is no such step. */
  const wakeLater = (found: Placed): boolean => {
    const step = journal.of(found.lane.key, found.ref);
    if (!step || step.woken) return false;
    if (dryRun) lines.push(`WOULD_WAKE ${found.lane.key} ${formatRef(found.ref)}`);
    else toWake.push(found);
    return true;
  };
  /** omo opens a session only from the folder it ran in. */
  const wrongFolder = (lane: Lane, session: string): boolean => {
    if (!sessionElsewhere(config.sessionsDir, cwdOf(lane), session)) return false;
    fail(
      `WRONG_FOLDER ${lane.key} is recorded in ${cwdOf(lane)}, its session in another folder; correct its cwd in the registry`,
    );
    return true;
  };
  /** Looks at the terminal the registry names. True when the lane is settled there, whichever way; false to open it. */
  const settledIn = async (old: SessionRef, lane: Lane, session: string | undefined): Promise<boolean> => {
    // The roles are opened before the lanes, so one of them may have this lane's old id.
    const reused = (await otherHolder(deps, old, lane)) !== undefined;
    const { status: agent, error } = reused ? {} : await statusLookup(rts, old);
    // No answer is no word that the lane is gone: herdr, once it is up, brings its agents back by itself.
    if (error && (await installed(deps, old))) {
      unsettled = true;
      fail(`UNREADABLE ${lane.key} ${formatRef(old)}: ${error}`.slice(0, 300));
      return true;
    }
    const hit: SessionHit = reused ? { id: "", via: "none" } : await resolveIn(old, lane);
    if (session && hit.id === session && isBare(old, table, hit.pid)) {
      if (wrongFolder(lane, session)) return true;
      // Closed for a session that another process holds as well, the lane would end with no agent of its own.
      const second = runningAs(table, lane, session, hit.pid);
      if (second) {
        unsettled = true;
        fail(`ELSEWHERE ${lane.key} runs as pid ${second.pid} too; the omo in ${formatRef(old)} is left alone`);
        return true;
      }
      // By the probe, which looks at the screen: herdr calls an omo with live monitors `working` between turns too.
      const doing = agent === undefined ? undefined : (await rts.for(old).probe(old)).status;
      if (!CLOSABLE.has(doing ?? "")) {
        // Often only for a moment: herdr shows an agent it has just started as working, or not at all.
        unsettled = true;
        fail(
          `BARE ${lane.key} ${formatRef(old)} runs without the lane's flags and is ${doing ?? "not made out"}; left alone`,
        );
      } else if (dryRun)
        lines.push(`WOULD_OPEN ${lane.key} session=${session} in place of the bare omo in ${formatRef(old)}`);
      else toOpen.push({ lane, ref: old, session });
      return true;
    }
    const cmd = table.find((p) => p.pid === hit.pid)?.cmd ?? "";
    const proved = hit.via === "argv" || hit.via === "child-env";
    // Right after its server restarts herdr still names the agents it remembers. The processes say what is there.
    let shown = agent !== undefined;
    if (shown && hit.pid === undefined) {
      const seen = await rts.for(old).probe(old);
      if (seen.foreground === undefined) unsettled = true;
      else if (seen.shellInFront) shown = false;
    }
    if (shown) {
      const ours =
        (session !== undefined && hit.id === session) ||
        names(cmd, lane, session) ||
        // Known by start time only: enough to see that all is as recorded, not to open that session again.
        (hit.id !== "" && hit.id === recordedId(lane) && old.id !== config.leadPane) ||
        (proved && sessionNamesLane(config.sessionsDir, cwdOf(lane), hit.id, lane.key));
      if (ours) {
        if (!session || !wakeLater({ lane, ref: old, session })) lines.push(`LIVE ${lane.key} ${formatRef(old)}`);
        return true;
      }
      // A runtime that starts afresh gives an old id to a new terminal: the lead's, or another lane's.
      const others = lanes.some(
        (l) =>
          l.key !== lane.key &&
          statusOf(l) !== "closed" &&
          ((hit.id !== "" && l.session === hit.id) || names(cmd, l, l.session || undefined)),
      );
      if (old.id !== config.leadPane && !others) {
        const runs = proved ? `session ${hit.id}, the registry has ${session}` : "an agent nothing ties to this lane";
        fail(`MISMATCH ${lane.key} ${formatRef(old)} runs ${runs}; left alone`);
        return true;
      }
    }
    // In its own terminal but not shown by the runtime yet: a run of this boot was cut off while it started.
    if (session && hit.id === session && hit.pid !== undefined) {
      if (!wakeLater({ lane, ref: old, session }))
        fail(`NOT_SHOWN ${lane.key} runs as pid ${hit.pid} in ${formatRef(old)}, which shows no agent; left alone`);
      return true;
    }
    // Opened by a run that was cut off right after: its shell may be about to start omo, so look again for a while.
    const step = journal.of(lane.key, old);
    if (!reused && step && !step.woken && (await rts.for(old).probe(old)).status !== "gone") unsettled = true;
    return false;
  };
  const look = async (lane: Lane): Promise<void> => {
    const status = statusOf(lane);
    const old = sessionOf(lane);
    // An old record of the lead is no lane.
    if (status === "closed" || lane.key === RESERVED_LANE_KEY) return;
    if (status === "done-claimed" || status === "verified-done") {
      lines.push(`SKIPPED ${lane.key} is ${status}`);
      return;
    }
    if (old && AGENT_SESSION_KINDS.has(old.runtime)) {
      lines.push(`SKIPPED ${lane.key} lives in ${old.runtime}, which keeps its sessions`);
      return;
    }
    const session = sessionFor(lane);
    if (old && (await settledIn(old, lane, session))) return;
    // Whoever paused it may have ended its agent on purpose, or gone on with the session on another machine.
    if (status === "paused" && !paused) {
      lines.push(`SKIPPED ${lane.key} is paused and has no agent; dori restore --paused opens it`);
      return;
    }
    // `dori launch` writes the lane down before its agent shows.
    if (deps.clock.now() - Date.parse(lane.openedAt) < LAUNCHING_MS) unsettled = true;
    const elsewhere = runningAs(table, lane, session);
    if (elsewhere) {
      // Often the lane's old agent on its way out: a runtime that is stopped does not wait for all of them.
      unsettled = true;
      fail(
        `ELSEWHERE ${lane.key} still runs as pid ${elsewhere.pid}, ${old ? `not in ${formatRef(old)}` : "in a terminal the registry does not name"}; left alone`,
      );
    } else if (!session)
      fail(
        `NO_SESSION ${lane.key} has no session of its own on record and none in its folder names it; reopen it by hand`,
      );
    else if (wrongFolder(lane, session)) return;
    else if (dryRun) lines.push(`WOULD_OPEN ${lane.key} session=${session}`);
    else toOpen.push({ lane, ...(old ? { ref: old } : {}), session });
  };
  for (const lane of lanes.sort((a, b) => a.key.localeCompare(b.key))) {
    try {
      await look(lane);
    } catch (e) {
      // One terminal that did not answer: worth another look, and no reason to leave the other lanes down.
      unsettled = true;
      fail(`UNREADABLE ${lane.key} ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  }
  return { toOpen, toWake, lines, failed, unsettled };
};
