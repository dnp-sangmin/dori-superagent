import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { hcLabels } from "./hc-labels.ts";
import { statusOf } from "./registry.ts";
import { CLOSABLE, installed, isBare, type Placed, processes, runningAs } from "./restore-plan.ts";
import type { ChosenRuntimes } from "./run.ts";
import { resolveSession } from "./session-id.ts";

const POLL_MS = 2_000;
const TURN_TRIES = 15;

/**
 * An omo that herdr brought back starts its monitors again and is told of them, so one that was idle a moment ago is
 * often in a turn of a few seconds. Half a minute is given for it to end; a longer turn is work, and is not cut off.
 */
const turnOver = async ({ clock }: FlowDeps, rts: ChosenRuntimes, ref: SessionRef): Promise<void> => {
  for (let i = 0; ; i++) {
    const { status } = await rts.for(ref).probe(ref);
    if (CLOSABLE.has(status)) return;
    if (i >= TURN_TRIES) throw new Error(`BARE in ${formatRef(ref)} and ${status} by now; left alone`);
    await clock.sleep(POLL_MS);
  }
};

/**
 * herdr keeps pane ids over a restart and brings the agents back one after another. So the lane's old pane is closed
 * before its session is opened, whether the bare omo is in it already or only a shell. Other runtimes hand old ids out
 * again, so there an old id proves nothing and is not touched.
 */
export const clearOld = async (
  deps: FlowDeps,
  rts: ChosenRuntimes,
  { lane, ref: old, session }: Placed,
): Promise<void> => {
  const { run, config, registry } = deps;
  const seen = await rts
    .for(old)
    .probe(old)
    .catch(async (e: unknown) => {
      if (await installed({ run }, old)) throw e;
      return undefined;
    });
  if (!seen || seen.status === "gone") return;
  const table = await processes(run);
  const hit = await resolveSession(old, lane.cwd ?? config.defaultCwd, table, {
    run,
    rts,
    sessionsDir: config.sessionsDir,
  });
  const bare = hit.id === session && isBare(old, table, hit.pid);
  if (hit.id === session && !bare) throw new Error(`its session runs in ${formatRef(old)} by now; left alone`);
  // Left by a run that was cut off before it started the agent: labelled as this lane's, with only the shell in it.
  const leftover =
    old.runtime === "hc" &&
    seen.shellInFront &&
    seen.foreground !== undefined &&
    (await hcLabels(run, old))?.["dori.lane"] === lane.key;
  if (leftover) return rts.for(old).close(old);
  const others = (await registry.scan()).lanes.some(
    (l) => l.key !== lane.key && statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(old),
  );
  if (old.runtime !== "herdr" || old.id === config.leadPane || others) {
    // Not ours to close; and while the session runs in it, not to be opened a second time either.
    if (bare) throw new Error(`its session runs in ${formatRef(old)}, which is also the lead's or another lane's`);
    return;
  }
  if (bare && !CLOSABLE.has(seen.status)) await turnOver(deps, rts, old);
  const second = bare ? runningAs(await processes(run), lane, session, hit.pid) : undefined;
  if (second) throw new Error(`ELSEWHERE by now, as pid ${second.pid}; the omo in ${formatRef(old)} is left alone`);
  // A foreground that could not be read counts as a shell in front elsewhere; it is no leave to close a pane.
  if (!bare && !(seen.shellInFront && seen.foreground !== undefined))
    throw new Error(`something else runs in ${formatRef(old)}; look at it by hand`);
  await rts.for(old).close(old);
};

/** Closes a terminal this run made whose agent did not stay up; one with anything but a shell in front is left to be looked at. */
export const dropEmpty = async (rts: ChosenRuntimes, ref: SessionRef): Promise<string> => {
  const seen = await rts.for(ref).probe(ref);
  if (seen.status === "gone") return "its terminal is gone";
  if (!seen.shellInFront || seen.foreground === undefined) return "its terminal is left open";
  await rts.for(ref).close(ref, "container");
  return "its terminal, back at the shell, was closed";
};
