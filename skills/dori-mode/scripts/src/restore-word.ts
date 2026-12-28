/** The first word a reopened lane gets with the command that opens it, and which lanes get none. */
import { WENT_DOWN } from "../../../../src/went-down.ts";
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

/** omo sends it by itself once the session is open. */
export const firstWord = (lane: Lane): string => {
  const refused = statusOf(lane) === "not-done" ? lane.objection : undefined;
  const reasons = refused ? ` Your done claim was refused: ${refused.reasons.join("; ")}.` : "";
  return `[LEAD] ${WENT_DOWN}${reasons}`.replaceAll(/\s+/g, " ");
};
