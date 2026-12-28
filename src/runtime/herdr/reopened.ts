import { formatRef, type SessionRef, type SessionRuntime } from "../types.ts";

/**
 * The session when `line` is how herdr itself brings an agent back after its server restarts: omo with nothing but the
 * path of its session file. Such an agent runs without its model, prompt, permission flags, extensions and environment.
 */
export const reopenedSession = (line: string): string | undefined =>
  /(?:^|\/)omo --session .*_([0-9a-f-]{36})\.jsonl$/.exec(line.trim())?.[1];

/** An agent between turns, by the runtime's own word. Anything else may be a turn, and is not closed. */
export const CLOSABLE: ReadonlySet<string> = new Set(["idle", "done"]);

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
    const { status, shellInFront } = await rt.probe(ref);
    // A stopped omo reads idle behind the shell someone works in.
    if (CLOSABLE.has(status) && !shellInFront) return;
    if (i >= TRIES)
      throw new Error(`the omo herdr reopened in ${formatRef(ref)} is ${shellInFront ? "behind a shell" : status}`);
    await sleep(POLL_MS);
  }
}
