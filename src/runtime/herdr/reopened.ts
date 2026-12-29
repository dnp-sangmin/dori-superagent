import { formatRef, type Probe, type SessionRef, type SessionRuntime } from "../types.ts";

/**
 * The session when `line` is how herdr itself brings an agent back after its server restarts: omo with nothing but the
 * path of its session file. Such an agent runs without its model, prompt, permission flags, extensions and environment.
 */
export const reopenedSession = (line: string): string | undefined =>
  /(?:^|\/)omo --session .*_([0-9a-f-]{36})\.jsonl$/.exec(line.trim())?.[1];

/** Why an omo is not ended now; undefined for one between turns with nothing under way. */
export const busy = ({ status, shellInFront, childTasks }: Probe): string | undefined => {
  // A stopped omo reads idle behind the shell someone works in.
  if (shellInFront) return "behind a shell";
  if (childTasks) return "running child tasks";
  return status === "idle" || status === "done" ? undefined : status;
};

const POLL_MS = 2_000;
const TRIES = 15;
/**
 * An omo that herdr brought back starts its monitors again and is told of them, so one that was idle a moment ago is
 * often in a turn of a few seconds. Half a minute is given for it to end; a longer turn is work, and is not cut off.
 */
export async function turnOver(
  rt: SessionRuntime,
  ref: SessionRef,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; ; i++) {
    const doing = busy(await rt.probe(ref));
    if (doing === undefined) return;
    if (i >= TRIES) throw new Error(`the omo herdr reopened in ${formatRef(ref)} is ${doing}`);
    await sleep(POLL_MS);
  }
}
