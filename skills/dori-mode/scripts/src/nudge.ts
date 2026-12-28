import type { FlowDeps } from "./done-flow.ts";
import type { SweepAct } from "./freshness.ts";
import { type Lane, statusOf } from "./registry.ts";
import { hasDraft, stoppedByProvider } from "./reports.ts";
import { runtimesOf } from "./run.ts";
import { readScreen, sendVerified } from "./sessions.ts";

type Ref = Parameters<typeof sendVerified>[2];
/** Undefined when the pane cannot be read: one lane whose pane is gone must not end the sweep of the others. */
export const screenOf = async (deps: FlowDeps, ref: Ref, lines?: number): Promise<string | undefined> => {
  try {
    return await readScreen(runtimesOf(deps), ref, lines);
  } catch (e) {
    console.error(`freshness ${ref.id}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
};

/** What a lane that its model provider stopped is told. */
export const GO_ON =
  "[LEAD] the model provider failed and your turn ended there. Go on where you stopped. This lifts no hold and gives no approval.";

type Sweep = { readonly deps: FlowDeps; readonly ref: Ref; readonly now: number; readonly acts: SweepAct[] };

/**
 * Asks a lane that has gone quiet for a progress line, once per silence. Unsent text in its input is named instead. Null:
 * the lane was paused, claimed or closed since the sweep read it, and is not the sweep's any more.
 */
export const nudgeSilent = async (
  { deps, ref, now, acts }: Sweep,
  record: Lane,
  silentMin: number,
): Promise<Lane | null> => {
  const screen = await screenOf(deps, ref);
  // What cannot be read may hold a draft: nothing is typed, and the next sweep looks again.
  if (screen === undefined) return record;
  const open = await deps.registry.read(record.key);
  if (!open || statusOf(open) !== statusOf(record)) return null;
  const text = `[LEAD] your work thread has had no update for ${silentMin} min. Post a 1-2 sentence progress line (done since last, next) and keep its status true.`;
  const draft = hasDraft(screen);
  const delivery = draft ? undefined : await sendVerified(runtimesOf(deps), deps.clock, ref, text);
  const latest = (await deps.registry.read(record.key)) ?? record;
  const lane = { ...latest, lastNudgeAt: now };
  await deps.registry.write(lane);
  if (draft) {
    const detail = `${silentMin} min silent and not nudged: unsent text stands in its input`;
    acts.push({ kind: "warning", lane: lane.key, detail });
  } else acts.push({ kind: "nudged", lane: lane.key, detail: `${silentMin} min silent, delivery ${delivery}` });
  // Typing takes seconds, and the lane may have been paused in them.
  return statusOf(lane) === statusOf(record) ? lane : null;
};

/** Tells a lane that its model provider stopped to go on, at most once per nudgeAfterMin; one not typed is tried again. */
export const wakeLane = async ({ deps, ref, now, acts }: Sweep, record: Lane): Promise<void> => {
  if (now - (record.lastWakeAt ?? 0) < deps.config.nudgeAfterMin * 60_000) return;
  // Read here, not earlier in the sweep: someone may have come to the pane or paused the lane since.
  const screen = await screenOf(deps, ref);
  if (screen === undefined || !stoppedByProvider(screen)) return;
  const open = await deps.registry.read(record.key);
  if (!open || statusOf(open) !== "working") return;
  // omo reports such a stop as an error or a block, which hc types into only by force. The screen has shown an empty input.
  const delivery = await sendVerified(runtimesOf(deps), deps.clock, ref, GO_ON, "any", true);
  if (delivery === "failed") return;
  const latest = await deps.registry.read(record.key);
  if (latest) await deps.registry.write({ ...latest, lastWakeAt: now });
  acts.push({ kind: "nudged", lane: record.key, detail: `model provider failed, delivery ${delivery}` });
};
