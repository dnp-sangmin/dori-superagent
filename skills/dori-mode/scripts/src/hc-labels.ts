import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type Lane, statusOf } from "./registry.ts";
import { iso, type Runner, runtimesOf } from "./run.ts";
import { procTable, resolveSession } from "./session-id.ts";
import { statusLookup } from "./sessions.ts";

/** hc's exit code for a terminal it does not have, and the one of a machine without hc. */
const NO_TERMINAL: ReadonlySet<number> = new Set([3, 127]);

type Labels = Readonly<Record<string, string>>;

/** The labels of an hc terminal; undefined for herdr or a terminal that is gone. Throws when hc cannot say. */
export const hcLabels = async (run: Runner, ref: SessionRef): Promise<Labels | undefined> => {
  if (ref.runtime !== "hc") return undefined;
  const got = await run(["hc", "--json", "get", ref.id]);
  if (got.code === 0) return (JSON.parse(got.out) as { labels?: Labels }).labels ?? {};
  if (NO_TERMINAL.has(got.code)) return undefined;
  throw new Error(`${formatRef(ref)}: ${(got.err || got.out).trim()}`.slice(0, 200));
};

/** What a terminal was opened as: a lane's key, else a role, else "" for one dori did not open. */
export const openedAs = (labels: Labels): string => labels["dori.lane"] ?? labels["dori.role"] ?? "";

/** Whether the lane's own session runs in this terminal, proved by the agent's command line or its children. */
const runsIn = async (deps: FlowDeps, ref: SessionRef, lane: Lane): Promise<boolean> => {
  if (!lane.session) return false;
  const rts = runtimesOf(deps);
  const { sessionsDir, defaultCwd } = deps.config;
  const hit = await resolveSession(ref, lane.cwd ?? defaultCwd, await procTable(deps.run), {
    run: deps.run,
    rts,
    sessionsDir,
  });
  return (hit.via === "argv" || hit.via === "child-env") && hit.id === lane.session;
};

/** Adopted before dori wrote down what the terminal had been opened as. */
const adoptedEarlier = (lane: Lane): boolean => lane.model === undefined && lane.adoptedLabel === undefined;

/** Who lives in a lane's terminal when it is not the lane: hc gives old ids out again after a restart, to a role as well. */
export const otherHolder = async (deps: FlowDeps, ref: SessionRef, lane: Lane): Promise<string | undefined> => {
  const labels = await hcLabels(deps.run, ref);
  const label = labels?.["dori.lane"];
  if (!labels || label === lane.key) return undefined;
  // An adopted terminal keeps what it was opened as. Lanes adopted before that was written down have no model on record,
  // and are known by the closed lane the label names, or by their session.
  if (lane.adoptedLabel === openedAs(labels)) return undefined;
  if (openedAs(labels) === "" && adoptedEarlier(lane)) return undefined;
  const { lanes } = await deps.registry.scan();
  const claims = (l: Lane) => statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(ref);
  const closed = lanes.some((l) => l.key === label && statusOf(l) === "closed");
  if (closed && !lanes.some((l) => l.key !== lane.key && claims(l))) return undefined;
  // No proof for the others: `dori sync --write` can have taken the session from whoever has the terminal now.
  if (adoptedEarlier(lane) && (await runsIn(deps, ref, lane))) return undefined;
  return label === undefined ? openedAs(labels) || "another program" : `lane ${label}`;
};

/**
 * A lane that was not brought back (done, or named in the report) keeps no claim on a terminal that is another's by now:
 * its pause, nudge or close would go to the lane living there, and a claim made from there would be taken for its own.
 */
export const giveUpIds = async (deps: FlowDeps): Promise<void> => {
  const { lanes } = await deps.registry.scan();
  for (const { key, sessionRef: ref } of lanes) {
    const lane = await deps.registry.read(key);
    if (!lane || statusOf(lane) === "closed" || !ref) continue;
    const holder = await otherHolder(deps, ref, lane).catch(() => undefined); // not told: as it was
    if (!holder) continue;
    // A label nobody here knows says too little of a lane adopted earlier: while an agent runs there, it may be its own.
    const known = lanes.some((l) => holder === `lane ${l.key}`);
    if (adoptedEarlier(lane) && !known && (await statusLookup(runtimesOf(deps), ref)).status !== undefined) continue;
    const latest = await deps.registry.read(key); // closed or moved while hc was asked: that holds
    if (!latest || statusOf(latest) === "closed" || !latest.sessionRef) continue;
    if (formatRef(latest.sessionRef) !== formatRef(ref)) continue;
    const { sessionRef: _ref, pane: _pane, tab: _tab, ...kept } = latest;
    const note = `its terminal ${formatRef(ref)} is gone; ${holder} has that id now`;
    await deps.registry.write({
      ...kept,
      history: [...(latest.history ?? []), { at: iso(deps.clock), status: statusOf(latest), note }],
    });
  }
};
