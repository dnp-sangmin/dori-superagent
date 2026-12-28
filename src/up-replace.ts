import type { Deps } from "./harness.ts";
import { reopenedSession, turnOver } from "./runtime/herdr/reopened.ts";
import { descendants, readTable, stopLeftovers } from "./runtime/processes.ts";
import type { SessionRef, SessionRuntime } from "./runtime/types.ts";

/** How many processes hold this session anywhere on the machine: two agents would write one conversation. */
export async function holders(d: Deps, id: string): Promise<number> {
  const { code, stdout } = await d.exec("ps", ["-A", "-ww", "-o", "args="]).catch(() => ({ code: 127, stdout: "" }));
  if (code !== 0) throw new Error(`the process table cannot be read, so an agent may still run its session ${id}`);
  return stdout.split("\n").filter((args) => new RegExp(`--session(?:-id)?[ =]\\S*${id}`).test(args)).length;
}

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
  // Looked at again after the wait: someone can have ended that omo and started another agent there.
  const { foreground = [] } = await rt.probe(ref);
  if (!foreground.some(({ argv }) => reopenedSession(argv.join(" ")) === id))
    throw new Error("something else runs in its terminal by now");
  const table = await readTable(run);
  if (typeof table === "string") throw new Error(`the processes cannot be read: ${table}`);
  const ran = table.filter((p) => reopenedSession(p.cmd) === id).flatMap((p) => [p, ...descendants(table, p.pid)]);
  await rt.close(ref, "session");
  // A closed omo takes a moment to end.
  for (let i = 0; (await holders(d, id)) > 0; i++) {
    if (i >= 30) throw new Error(`the agent that ran its session ${id} does not end`);
    await sleep(1_000);
  }
  // What it started outlives it, and the role starts its monitors again.
  await stopLeftovers(run, ran);
}
