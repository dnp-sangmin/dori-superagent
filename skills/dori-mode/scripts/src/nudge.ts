import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import type { Lane } from "./registry.ts";
import { runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";

type Ref = Parameters<typeof sendVerified>[2];
type Sweep = { readonly deps: FlowDeps; readonly ref: Ref; readonly now: number; readonly acts: SweepAct[] };

/** Asks a lane that has gone quiet for a progress line, once per silence. */
export const nudgeSilent = async ({ deps, ref, now, acts }: Sweep, record: Lane, silentMin: number): Promise<Lane> => {
  const text = `[LEAD] your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`;
  const delivery = await sendVerified(runtimesOf(deps), deps.clock, ref, text);
  const lane = { ...record, lastNudgeAt: now };
  await deps.registry.write(lane);
  acts.push({ kind: "nudged", lane: lane.key, detail: `${silentMin} min silent, delivery ${delivery}` });
  return lane;
};

/** Tells a lane that its model provider stopped to go on, at most once per nudgeAfterMin; one not typed is tried again. */
export const wakeLane = async ({ deps, ref, now, acts }: Sweep, record: Lane): Promise<void> => {
  if (now - (record.lastNudgeAt ?? 0) < deps.config.nudgeAfterMin * 60_000) return;
  const text = "[LEAD] the model provider failed and your turn ended there. Go on where you stopped.";
  // omo reports such a stop as an error or a block, which hc types into only by force. The screen has shown an empty input.
  const delivery = await sendVerified(runtimesOf(deps), deps.clock, ref, text, "any", true);
  if (delivery !== "failed") await deps.registry.write({ ...record, lastNudgeAt: now });
  acts.push({ kind: "nudged", lane: record.key, detail: `model provider failed, delivery ${delivery}` });
};
