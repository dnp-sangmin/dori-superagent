/** Whether a reopened lane is spoken to, and what it is told. */
import type { FlowDeps } from "./done-flow.ts";
import { leadSpokeSince } from "./goal-record.ts";
import { type Lane, statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";

/**
 * What a lane waits for by its own last report (`blocked`, `halted`, `done`), when nobody has answered it since: such a
 * lane gets its session back and no word to go on. An objection to its done claim, or a word of the lead, is an answer.
 */
export const waitingFor = ({ config }: FlowDeps, lane: Lane, session: string): string | undefined => {
  let progress: ReturnType<Reports["read"]>;
  try {
    progress = new Reports(config.stateDir).read(lane.key);
  } catch {
    return undefined; // a line torn by the crash; freshness names it, and a lane is not left asleep for it
  }
  if (!progress || progress.state === "running" || progress.state === "stalled") return undefined;
  const at = Date.parse(progress.lastEvent.at);
  const objected = Date.parse(lane.objection?.at ?? "") > at;
  const answered = leadSpokeSince(config.sessionsDir, lane.cwd ?? config.defaultCwd, session, at);
  return objected || answered ? undefined : progress.state;
};

/** The one text a reopened lane gets; `mark` is how a later run finds it in the session. */
export const wakeText = ({ config }: FlowDeps, lane: Lane, session: string, mark: string, terminal: string): string => {
  const text = `[LEAD] (${mark}) This machine or your terminal went down, and your session was reopened in ${terminal}. Whatever you had running has ended: look at your monitors and background jobs, start again the ones you still need, then go on from your last step. Files in the temp folder may be gone.`;
  const { objection } = lane;
  if (statusOf(lane) !== "not-done" || !objection) return text;
  // The objection was written down, but with the terminal gone it reached nobody: the lane still thinks it is done.
  const told = leadSpokeSince(config.sessionsDir, lane.cwd ?? config.defaultCwd, session, Date.parse(objection.at) - 1);
  if (told) return text;
  const reasons = objection.reasons.join("; ").replaceAll("`", "'").replaceAll("$(", "(");
  return `${text} Your done claim was refused meanwhile, not done: ${reasons}; keep working, claim again when fixed.`;
};
