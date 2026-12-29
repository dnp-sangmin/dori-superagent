import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { jobUnder } from "./runtime/herdr/jobs.ts";
import { busy, reopenedSession, turnOver } from "./runtime/herdr/reopened.ts";
import { descendants, readTable, stopLeftovers } from "./runtime/processes.ts";
import type { SessionRef, SessionRuntime } from "./runtime/types.ts";

const commandLines = async (d: Deps, id: string): Promise<string[]> => {
  const { code, stdout } = await d.exec("ps", ["-A", "-ww", "-o", "args="]).catch(() => ({ code: 127, stdout: "" }));
  if (code !== 0) throw new Error(`the process table cannot be read, so an agent may still run its session ${id}`);
  return stdout.split("\n");
};
/** How many processes hold this session anywhere on the machine: two agents would write one conversation. */
export const holders = async (d: Deps, id: string): Promise<number> =>
  // The path of a session file can hold spaces.
  (await commandLines(d, id)).filter((args) => new RegExp(`--session(?:-id)?[ =].*${id}`).test(args)).length;
/** Those of them that herdr put back itself. */
export const bareHolders = async (d: Deps, id: string): Promise<number> =>
  (await commandLines(d, id)).filter((args) => reopenedSession(args) === id).length;

/**
 * Ends the bare omo that herdr put back in `ref` with session `id`, between two turns, and what it started: two agents
 * would write one conversation. Nothing else is closed, since a pane id alone does not say whose shell it is.
 */
export async function endReopened(
  d: Deps,
  rt: SessionRuntime,
  ref: SessionRef,
  id: string,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const run = async (argv: readonly string[]) => {
    const { code, stdout, stderr } = await d.exec(argv[0] ?? "", argv.slice(1));
    return { code, out: stdout, err: stderr };
  };
  await turnOver(rt, ref, sleep);
  /** The pid of that omo, still there and at rest: in the wait someone can have ended it and started another agent. */
  const atRest = async (): Promise<number> => {
    const now = await rt.probe(ref);
    const pid = now.foreground?.find(({ argv }) => reopenedSession(argv.join(" ")) === id)?.pid;
    if (pid === undefined) throw new Error("something else runs in its terminal by now");
    const doing = busy(now);
    if (doing) throw new Error(`the omo herdr reopened is ${doing}`);
    return pid;
  };
  const pid = await atRest();
  const table = await readTable(run);
  if (typeof table === "string") throw new Error(`the processes cannot be read: ${table}`);
  const agent = table.find((p) => p.pid === pid && reopenedSession(p.cmd) === id);
  if (!agent) throw new Error("the omo herdr reopened has just ended");
  const job = jobUnder(table, pid, /--session (.*)\/[^/]*$/.exec(agent.cmd.trim())?.[1] ?? "", id);
  if (job) throw new Error(`the omo herdr reopened is running a command, pid ${job}`);
  const ran = [agent, ...descendants(table, pid)];
  // Right before the close, so that a turn which began meanwhile is not cut off.
  if ((await atRest()) !== pid) throw new Error("something else runs in its terminal by now");
  await rt.close(ref, "session");
  // A closed omo takes a moment to end.
  for (let i = 0; (await holders(d, id)) > 0; i++) {
    if (i >= 30) throw new Error(`the agent that ran its session ${id} does not end`);
    await sleep(1_000);
  }
  // What it started outlives it, and the role starts its monitors again.
  const receipt = await stopLeftovers(run, ran);
  if (/not checked|incomplete/.test(receipt)) console.error(`dori: ${refText(ref)}: ${receipt}`);
}
