/** The first word a reopened lane gets with the command that opens it, and which lanes get none. */
import { goalPaused } from "./goal-record.ts";
import { type Lane, statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";

/** Why a lane is not told to go on: it waits for an answer, or was told to stop. A reached ceiling is a blocker report. */
export const waitsFor = (
  { stateDir, sessionsDir }: { readonly stateDir: string; readonly sessionsDir: string },
  lane: Lane,
  cwd: string,
  session: string,
): string | undefined => {
  const status = statusOf(lane);
  if (status !== "working" && status !== "not-done") return `it is ${status}`;
  if (goalPaused(sessionsDir, cwd, session)) return "its goal is paused";
  const progress = new Reports(stateDir).read(lane.key);
  if (!progress || progress.state === "running" || progress.state === "stalled") return undefined;
  // A refused claim is the answer to a done report.
  if (progress.state === "done" && status === "not-done") return undefined;
  return `its last report is ${progress.lastReport?.kind ?? progress.state}`;
};

/**
 * omo sends it by itself once the session is open. The engine holds a turn that was cut off until someone speaks, so
 * without it such a lane stays idle with its monitors running.
 */
export const firstWord = (lane: Lane): string =>
  [
    "[LEAD] This machine or your terminal went down, and your session was reopened.",
    // The registry does not know of a pause that was not confirmed.
    "If you were told to wait, keep waiting. Otherwise go on from where you stopped.",
    "Look first whether the command that ran at that moment took effect, and do not do it twice.",
    "Look also which of your monitors and background jobs still run before you start one again.",
    ...(statusOf(lane) === "not-done" && lane.objection
      ? [`Your done claim was refused: ${lane.objection.reasons.join("; ")}.`]
      : []),
    "This lifts no hold and approves nothing.",
  ]
    .join(" ")
    .replaceAll(/\s+/g, " ");
