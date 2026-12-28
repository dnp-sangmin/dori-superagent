import { formatRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { statusOf } from "./registry.ts";
import { type Found, isBare } from "./restore-plan.ts";
import type { ChosenRuntimes } from "./run.ts";
import { procTable, resolveSession } from "./session-id.ts";

const POLL_MS = 2_000;
const EXIT_TRIES = 15;

/**
 * herdr keeps pane ids over a restart and brings the agents back one after another. So the lane's old pane is closed
 * before its session is opened, whether the bare omo is in it already or only a shell. Other runtimes hand old ids out
 * again, so there an old id proves nothing and is not touched.
 */
export const clearOld = async (
  { run, clock, config, registry }: FlowDeps,
  rts: ChosenRuntimes,
  { lane, ref: old, session }: Found,
): Promise<void> => {
  const seen = await rts.for(old).probe(old);
  if (seen.status === "gone") return;
  const table = await procTable(run);
  const hit = await resolveSession(old, lane.cwd ?? config.defaultCwd, table, {
    run,
    rts,
    sessionsDir: config.sessionsDir,
  });
  const bare = hit.id === session && isBare(old, table, hit.pid);
  if (hit.id === session && !bare) throw new Error(`its session runs in ${formatRef(old)} by now; left alone`);
  const others = (await registry.scan()).lanes.some(
    (l) => l.key !== lane.key && statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(old),
  );
  if (old.runtime !== "herdr" || old.id === config.leadPane || others) return;
  if (bare && (seen.status === "working" || seen.status === "blocked"))
    throw new Error(`BARE in ${formatRef(old)} and ${seen.status} by now; left alone`);
  // A foreground that could not be read counts as a shell in front elsewhere; it is no leave to close a pane.
  if (!bare && !(seen.shellInFront && seen.foreground !== undefined))
    throw new Error(`something else runs in ${formatRef(old)}; look at it by hand`);
  await rts.for(old).close(old);
  if (!bare) return;
  for (let i = 0; i < EXIT_TRIES; i++) {
    if (!(await procTable(run)).some((p) => p.pid === hit.pid)) return;
    await clock.sleep(POLL_MS);
  }
  throw new Error(`pid ${hit.pid} still holds the session after its pane was closed`);
};
