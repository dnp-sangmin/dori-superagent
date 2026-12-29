/** The first word a reopened lane gets with the command that opens it, and which lanes get none. */
import { join, resolve } from "node:path";

import { WENT_DOWN } from "../../../../src/went-down.ts";
import { goalPaused } from "./goal-record.ts";
import { type Lane, statusOf } from "./registry.ts";
import { ReportError, Reports } from "./reports.ts";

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
  let progress: ReturnType<Reports["read"]>;
  try {
    progress = new Reports(stateDir).read(lane.key);
  } catch (e) {
    // Its old pane may be closed already: a line that a power cut tore must not keep the lane down.
    if (e instanceof ReportError) return "its reports cannot be read";
    throw e;
  }
  if (!progress || progress.state === "running" || progress.state === "stalled") return undefined;
  // A refused claim is the answer to a done report.
  if (progress.state === "done" && status === "not-done") return undefined;
  return `its last report is ${progress.lastReport?.kind ?? progress.state}`;
};

/** omo sends it by itself once the session is open. */
export const firstWord = ({ stateDir }: { readonly stateDir: string }, lane: Lane): string => {
  // Not the reasons themselves: they are free text, and this is typed into a shell.
  const record = join(resolve(stateDir), "lanes", `${lane.key}.json`);
  const refused = ` Your done claim was refused: the reasons are under objection in ${record}.`;
  return `[LEAD] ${WENT_DOWN}${statusOf(lane) === "not-done" ? refused : ""}`;
};
