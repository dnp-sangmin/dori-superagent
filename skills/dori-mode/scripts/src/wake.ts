import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import { laneGoalActive } from "./goal-record.ts";
import { pauseAsked } from "./pause.ts";
import { type Lane, statusOf } from "./registry.ts";
import { stoppedByProvider } from "./reports.ts";
import { runtimesOf } from "./run.ts";
import { readScreen, sendVerified } from "./sessions.ts";

const GO_ON =
  "[LEAD] the model provider failed and your turn ended there. Go on where you stopped. This lifts no hold and gives no approval.";
const MOST_WAKES = 6;

type Sweep = {
  readonly deps: FlowDeps;
  readonly ref: Parameters<typeof sendVerified>[2];
  readonly now: number;
  readonly acts: SweepAct[];
};

/**
 * Tells a stalled lane to go on when it was its model provider that ended the turn. Nothing outside the lane says that
 * the provider is back, so the message itself is the try: one per nudgeAfterMin, and after MOST_WAKES a person is told.
 * A goal that is still active goes on by itself.
 */
export const wakeStopped = async ({ deps, ref, now, acts }: Sweep, { key, wakes }: Lane): Promise<void> => {
  const { stateDir, sessionsDir, defaultCwd, nudgeAfterMin } = deps.config;
  const count = wakes?.count ?? 0;
  if (count > MOST_WAKES || now - (wakes?.at ?? 0) < nudgeAfterMin * 60_000) return;
  if (!stoppedByProvider(await readScreen(runtimesOf(deps), ref))) return;
  // Read after the screen: someone may have paused, claimed or closed the lane since the sweep read it.
  const lane = await deps.registry.read(key);
  if (!lane || statusOf(lane) !== "working" || pauseAsked(stateDir, key)) return;
  if (laneGoalActive(sessionsDir, lane.cwd ?? defaultCwd, key, Date.parse(lane.openedAt))) return;
  if (count === MOST_WAKES) {
    acts.push({
      kind: "stalled",
      lane: key,
      detail: `still stopped after ${count} messages to go on; no more are sent`,
    });
  } else {
    // omo reports this stop as an error or a block, and hc types into such a lane only by force. The input was empty.
    const delivery = await sendVerified(runtimesOf(deps), deps.clock, ref, GO_ON, "any", true);
    if (delivery === "failed") return;
    acts.push({ kind: "nudged", lane: key, detail: `model provider failed, delivery ${delivery}` });
  }
  const latest = await deps.registry.read(key);
  if (latest) await deps.registry.write({ ...latest, wakes: { count: count + 1, at: now } });
};

/** The lane runs again, so its next stop is counted from zero. */
export const forgetWakes = async (deps: FlowDeps, lane: Lane): Promise<Lane> => {
  if (!lane.wakes) return lane;
  const rested = { ...lane, wakes: undefined };
  await deps.registry.write(rested);
  return rested;
};

export const stallAct = (deps: FlowDeps, lane: string, why: string): SweepAct => {
  const held = pauseAsked(deps.config.stateDir, lane) ? "; a pause was asked for, so it is not told to go on" : "";
  return { kind: "stalled", lane, detail: why + held };
};
