import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import { laneGoalActive } from "./goal-record.ts";
import { pauseAsked } from "./pause.ts";
import { type Lane, statusOf } from "./registry.ts";
import { type Progress, stoppedByProvider } from "./reports.ts";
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

/** The messages of this stop. Only a new report ends the count: the turn that a message starts shows as work and can fail again. */
const wakesOf = ({ wakes }: Lane, { lastReport }: Progress): number =>
  wakes && wakes.at >= Date.parse(lastReport?.at ?? "1970") ? wakes.count : 0;

/**
 * Tells a stalled lane to go on when it was its model provider that ended the turn. Nothing outside the lane says that
 * the provider is back, so the message itself is the try: one per nudgeAfterMin, and after MOST_WAKES a person is told.
 * A goal that is still active goes on by itself.
 *
 * `fresh`: this sweep is the first to see the stall. It is named then, but not for each message that failed too.
 */
export const wakeStopped = async (
  { deps, ref, now, acts }: Sweep,
  record: Lane,
  progress: Progress,
  fresh: boolean,
): Promise<void> => {
  const { stateDir, sessionsDir, defaultCwd, nudgeAfterMin } = deps.config;
  const { key, wakes } = record;
  const count = wakesOf(record, progress);
  const due = count <= MOST_WAKES && now - (wakes?.at ?? 0) >= nudgeAfterMin * 60_000;
  if (!fresh && !due) return;
  const stopped = stoppedByProvider(await readScreen(runtimesOf(deps), ref));
  if (fresh && !(stopped && count > 0)) {
    const held = pauseAsked(stateDir, key) ? "; a pause was asked for, so it is not told to go on" : "";
    acts.push({ kind: "stalled", lane: key, detail: progress.lastEvent.text + held });
  }
  if (!stopped || !due) return;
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
