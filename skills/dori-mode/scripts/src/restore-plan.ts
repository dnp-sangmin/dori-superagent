/** What dori restore has to do, read from the registry, the terminals and the process table. It changes nothing. */
import { AGENT_SESSION_KINDS, formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import { type FlowDeps, openedFor } from "./done-flow.ts";
import { laneSession, sessionElsewhere, sessionNamesLane } from "./goal-record.ts";
import { launchStatus } from "./launch-finished.ts";
import { type Lane, RESERVED_LANE_KEY, sessionOf, statusOf } from "./registry.ts";
import { type ChosenRuntimes, type Runner, runtimesOf } from "./run.ts";
import { AGENT, descendants, type Proc, procTable, resolveSession } from "./session-id.ts";

/** This user's processes. An empty answer is a failed one: it would read as "nothing runs", and every session as free. */
export const processes = async (run: Runner): Promise<Proc[]> => {
  const table = await procTable(run);
  if (table.length === 0) throw new Error("ps lists no process");
  return table;
};

/** An agent with the lane's session or launch prompt. A monitor or a jq that only reads the session's file is not one. */
const names = (cmd: string, lane: Lane, session: string | undefined): boolean =>
  AGENT.test(cmd) &&
  ((session !== undefined && new RegExp(`--session .*${session}`).test(cmd)) ||
    cmd.includes(`You are the ${lane.key} lane; report as`));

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
export const installed = async (run: Runner, ref: SessionRef): Promise<boolean> =>
  (await run([ref.runtime, "--version"])).code !== 127;

/**
 * How herdr itself brings an agent back after its server restarts: omo with nothing but the path of its session file.
 * Such a lane runs without its model, permission flags, extensions and environment. dori gives the id, not a path, so an
 * agentCommand without flags does not look like this.
 */
export const isBare = (ref: SessionRef, table: readonly Proc[], pid: number | undefined): boolean =>
  ref.runtime === "herdr" &&
  /(?:^|\/)omo --session .+\.jsonl$/.test(table.find((p) => p.pid === pid)?.cmd.trim() ?? "");

const NO_AGENT: ReadonlySet<string> = new Set(["gone", "shell", "unknown"]);
/** The status of the agent a terminal shows, as `dori launch` reads it: from the screen for one that reports none. */
export const agentIn = async (rts: ChosenRuntimes, ref: SessionRef): Promise<{ status?: string; error?: string }> => {
  const { status, ...rest } = await launchStatus(rts, ref);
  return status === undefined || NO_AGENT.has(status) ? rest : { ...rest, status };
};

/** An agent between turns, by the runtime's own word. Anything else may be a turn, and is not closed. */
export const CLOSABLE: ReadonlySet<string> = new Set(["idle", "done"]);

/** `ref`: the lane's old terminal, if its record still names one. */
export type Found = { readonly lane: Lane; readonly ref?: SessionRef; readonly session: string };
/** `unsettled`: something was left for what may be over in a moment, so it is worth another look. */
export type Plan = { readonly toOpen: Found[]; readonly lines: string[]; readonly unsettled: boolean };
/** `dryRun` names what would be done. `paused` opens paused lanes too. */
export type RestoreOptions = { readonly dryRun?: boolean; readonly paused?: boolean };

/** What is in a lane's terminal: `bare` is the omo herdr reopened there, `passing` a doubt that may be over in a moment. */
type Seen =
  "live" | "none" | { readonly bare: number | undefined } | { readonly doubt: string; readonly passing?: boolean };

/** Before a session was read out of its file's path, sync wrote the path down. */
const recordedId = ({ session }: Lane): string | undefined =>
  (/_([0-9a-f-]{36})\.jsonl$/.exec(session ?? "")?.[1] ?? session) || undefined;

export const planRestore = async (deps: FlowDeps, options: RestoreOptions): Promise<Plan> => {
  const { config, run } = deps;
  const rts: ChosenRuntimes = runtimesOf(deps);
  const lines: string[] = [];
  const toOpen: Found[] = [];
  let unsettled = false;
  const { lanes, unreadable } = await deps.registry.scan();
  for (const path of unreadable) lines.push(`LEFT ${path}: cannot be read`);
  const table = await processes(run);
  const cwdOf = (lane: Lane): string => lane.cwd ?? config.defaultCwd;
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

  const lookIn = async (ref: SessionRef, lane: Lane, session: string | undefined): Promise<Seen> => {
    // A terminal dori opened for a lane has its key as label, so one without it is someone else's with the old id. An
    // adopted lane's has whatever label it had.
    if (ref.runtime === "hc" && lane.model !== undefined && (await openedFor(run, ref)) !== lane.key) return "none";
    const { status, error } = await agentIn(rts, ref);
    // No answer is no word that the lane is gone: herdr, once it is up, brings its agents back by itself.
    if (error) return (await installed(run, ref)) ? { doubt: error, passing: true } : "none";
    const hit = await resolveSession(ref, cwdOf(lane), table, { run, rts, sessionsDir: config.sessionsDir });
    if (isBare(ref, table, hit.pid)) {
      if (hit.id !== session)
        return { doubt: "an omo herdr reopened runs there, in a session that is not surely the lane's" };
      // By the probe, which looks at the screen: herdr calls an omo with live monitors `working` between turns too.
      const doing = status === undefined ? "not made out" : (await rts.for(ref).probe(ref)).status;
      return CLOSABLE.has(doing)
        ? { bare: hit.pid }
        : { doubt: `runs without its flags and is ${doing}`, passing: true };
    }
    let shown = status !== undefined;
    // Right after its server restarts herdr still names the agents it remembers. The processes say what is there.
    if (shown && hit.pid === undefined) {
      const seen = await rts.for(ref).probe(ref);
      if (seen.foreground === undefined) return { doubt: "what runs in its terminal cannot be read", passing: true };
      if (seen.shellInFront) shown = false;
    }
    const cmd = table.find((p) => p.pid === hit.pid)?.cmd ?? "";
    const own = hit.id !== "" && (hit.id === session || hit.id === recordedId(lane));
    if (shown)
      return own || names(cmd, lane, session) ? "live" : { doubt: "an agent that is not this lane's runs there" };
    return own ? { doubt: `runs as pid ${hit.pid}, but its terminal shows no agent`, passing: true } : "none";
  };

  const look = async (lane: Lane): Promise<void> => {
    const left = (why: string): void => void lines.push(`LEFT ${lane.key}: ${why}`.slice(0, 300));
    const status = statusOf(lane);
    const ref = sessionOf(lane);
    // An old record of the lead is no lane.
    if (status === "closed" || lane.key === RESERVED_LANE_KEY) return;
    if (status === "done-claimed" || status === "verified-done")
      return void lines.push(`SKIPPED ${lane.key} is ${status}`);
    if (ref && AGENT_SESSION_KINDS.has(ref.runtime))
      return void lines.push(`SKIPPED ${lane.key} lives in ${ref.runtime}, which keeps its sessions`);
    const session = sessionFor(lane);
    const found = ref ? await lookIn(ref, lane, session) : "none";
    if (ref && found === "live") return void lines.push(`LIVE ${lane.key} ${formatRef(ref)}`);
    if (typeof found === "object" && "doubt" in found) {
      unsettled ||= found.passing === true;
      return left(`${ref ? formatRef(ref) : ""}: ${found.doubt}`);
    }
    // Whoever paused it may have ended its agent on purpose, or gone on with the session on another machine.
    if (status === "paused" && !options.paused)
      return void lines.push(`SKIPPED ${lane.key} is paused; dori restore --paused opens it`);
    if (lane.model === undefined) return left("it was adopted, so the command to open it with is not known");
    // Also a lane that `dori launch` is just opening: it writes the lane down before omo writes a session.
    if (!session) return left("no session is surely its own");
    const bare = typeof found === "object" ? found : undefined;
    const other = runningAs(table, lane, session, bare?.bare);
    if (other) {
      // Often its old agent on the way out: a runtime that is stopped does not wait for all of them.
      unsettled = true;
      return left(`its session is open as pid ${other.pid}, not in its own terminal`);
    }
    if (sessionElsewhere(config.sessionsDir, cwdOf(lane), session))
      return left(`its session belongs to another folder than ${cwdOf(lane)}; correct its cwd in the registry`);
    if (options.dryRun)
      lines.push(`WOULD_OPEN ${lane.key} session=${session}${bare ? " in place of the omo herdr reopened" : ""}`);
    else toOpen.push({ lane, ...(ref ? { ref } : {}), session });
  };
  for (const lane of lanes.sort((a, b) => a.key.localeCompare(b.key))) {
    try {
      await look(lane);
    } catch (e) {
      // One terminal that did not answer is no reason to leave the other lanes down.
      unsettled = true;
      lines.push(`LEFT ${lane.key}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  }
  return { toOpen, lines, unsettled };
};
