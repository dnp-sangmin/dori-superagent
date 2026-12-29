import { interactiveShellInFront } from "./runtime/foreground.ts";
import type { Probe, SessionRef, SessionRuntime } from "./runtime/types.ts";

/** How long a runtime gets for one answer: a call that hangs would keep every other role down, and the lock held. */
export const ANSWER_MS = 10_000;

export async function answersIn<T>(ms: number, call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1_000} s`)), ms);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

export type Sleep = (ms: number) => Promise<void>;
export const look = (rt: Pick<SessionRuntime, "probe">, ref: SessionRef): Promise<Probe> =>
  answersIn(ANSWER_MS, rt.probe(ref));

/**
 * Whether a started command runs, and still does after three seconds: a loop that finds its lock held, or an omo that
 * cannot open its session, is in front for a moment. A foreground that cannot be read says nothing against it.
 */
export async function runs(rt: Pick<SessionRuntime, "probe">, ref: SessionRef, sleep: Sleep): Promise<boolean> {
  for (let i = 0, seen = 0, shell = false; ; i++) {
    const { status, foreground = [] } = await look(rt, ref);
    if (status === "gone") return false;
    if (foreground.length > 0) {
      shell = interactiveShellInFront(foreground);
      if (!shell) seen++;
      if (shell && seen > 0) return false;
    }
    if (seen > 12) return true;
    if (i >= 52) return !shell;
    await sleep(250);
  }
}
