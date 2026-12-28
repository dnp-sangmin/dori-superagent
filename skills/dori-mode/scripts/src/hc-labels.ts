import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import { type Lane, type Registry, statusOf } from "./registry.ts";
import { type Clock, iso, type Runner } from "./run.ts";

/** hc's exit code for a terminal it does not have, and the one of a machine without hc. */
const NO_TERMINAL: ReadonlySet<number> = new Set([3, 127]);

/** The labels dori gave an hc terminal; none for herdr or a terminal that is gone. Throws when hc cannot say. */
export const hcLabels = async (run: Runner, ref: SessionRef): Promise<Readonly<Record<string, string>>> => {
  if (ref.runtime !== "hc") return {};
  const got = await run(["hc", "--json", "get", ref.id]);
  if (got.code === 0) return (JSON.parse(got.out) as { labels?: Record<string, string> }).labels ?? {};
  if (NO_TERMINAL.has(got.code)) return {};
  throw new Error(`${formatRef(ref)}: ${(got.err || got.out).trim()}`.slice(0, 200));
};

type Deps = { readonly run: Runner; readonly registry: Registry; readonly clock: Clock };

/** Who lives in a lane's terminal when it is not the lane: hc gives old ids out again after a restart, to a role as well. */
export const otherHolder = async (
  { run, registry }: Omit<Deps, "clock">,
  ref: SessionRef,
  key: string,
): Promise<string | undefined> => {
  const { "dori.lane": label, "dori.role": role } = await hcLabels(run, ref);
  if (label === undefined) return role;
  if (label === key) return undefined;
  // An adopted terminal keeps the label of the lane it was opened for. With that lane closed it is the adopter's.
  const { lanes } = await registry.scan();
  const claims = (l: Lane) => statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(ref);
  const closed = lanes.some((l) => l.key === label && statusOf(l) === "closed");
  return closed && !lanes.some((l) => l.key !== key && claims(l)) ? undefined : `lane ${label}`;
};

/**
 * A lane that was not brought back (done, or named in the report) keeps no claim on a terminal that is another's by now:
 * its pause, nudge or close would go to the lane living there, and a claim made from there would be taken for its own.
 */
export const giveUpIds = async (deps: Deps): Promise<void> => {
  for (const lane of (await deps.registry.scan()).lanes) {
    if (statusOf(lane) === "closed" || !lane.sessionRef) continue;
    const holder = await otherHolder(deps, lane.sessionRef, lane.key).catch(() => undefined); // not told: as it was
    if (!holder) continue;
    const { sessionRef: ref, pane: _pane, tab: _tab, ...kept } = lane;
    const note = `its terminal ${formatRef(ref)} is gone; ${holder} has that id now`;
    await deps.registry.write({
      ...kept,
      history: [...(lane.history ?? []), { at: iso(deps.clock), status: statusOf(lane), note }],
    });
  }
};
