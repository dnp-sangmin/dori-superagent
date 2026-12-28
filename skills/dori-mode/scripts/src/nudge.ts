import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import type { Lane } from "./registry.ts";
import { runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";

type Ref = Parameters<typeof sendVerified>[2];

export const nudgeDue = (deps: FlowDeps, lane: Lane): boolean =>
  deps.clock.now() - (lane.lastNudgeAt ?? 0) >= deps.config.nudgeAfterMin * 60_000;

/** Types one line into a lane that has gone quiet and records when. */
const nudge = async (deps: FlowDeps, ref: Ref, record: Lane, acts: SweepAct[], text: string, why: string) => {
  const delivery = await sendVerified(runtimesOf(deps), deps.clock, ref, `[LEAD] ${text}`);
  const lane = { ...record, lastNudgeAt: deps.clock.now() };
  await deps.registry.write(lane);
  acts.push({ kind: "nudged", lane: lane.key, detail: `${why}, delivery ${delivery}` });
  return lane;
};

export const nudgeSilent = (deps: FlowDeps, ref: Ref, record: Lane, silentMin: number, acts: SweepAct[]) =>
  nudge(
    deps,
    ref,
    record,
    acts,
    `your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`,
    `${silentMin} min silent`,
  );

export const wakeLane = (deps: FlowDeps, ref: Ref, record: Lane, acts: SweepAct[]) =>
  nudge(
    deps,
    ref,
    record,
    acts,
    "the model provider failed and your turn ended there. Go on where you stopped.",
    "model provider failed",
  );
