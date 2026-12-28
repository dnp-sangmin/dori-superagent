import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { Runner } from "./run.ts";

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

/** Who lives in a lane's terminal when it is not the lane: hc gives old ids out again after a restart, to a role as well. */
export const otherHolder = async (run: Runner, ref: SessionRef, key: string): Promise<string | undefined> => {
  const { "dori.lane": lane, "dori.role": role } = await hcLabels(run, ref);
  if (lane !== undefined) return lane === key ? undefined : `lane ${lane}`;
  return role;
};
