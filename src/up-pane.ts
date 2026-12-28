import { basename } from "node:path";
import type { Deps } from "./harness.ts";
import { interactiveShellInFront } from "./runtime/foreground.ts";
import type { ForegroundProcess, Probe, SessionRef, SessionRuntime } from "./runtime/types.ts";

/**
 * What a role's old terminal holds. `reopened`: herdr's server reopens an agent by itself when it comes back, as
 * `omo --session <file>` and nothing more. Without the role's instructions and model it looks alive and is not the
 * role. `something`: not surely one of the others.
 */
export type Held =
  | { readonly by: "nobody" | "role" | "shell" | "something" }
  | { readonly by: "reopened"; readonly session: string; readonly pid: number | undefined; readonly idle: boolean };

const isRole = (probe: Probe): boolean =>
  probe.foreground?.some(({ argv }) => argv.includes("--append-system-prompt")) === true;

function reopened({ foreground, status }: Probe): Extract<Held, { by: "reopened" }> | undefined {
  for (const { argv, pid } of foreground ?? []) {
    const [program = "", flag, session = "", ...more] = argv;
    const id = /(?:^|[_/])([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\.jsonl)?$/.exec(session)?.[1];
    if (basename(program) === "omo" && flag === "--session" && id !== undefined && more.length === 0)
      return { by: "reopened", session: id, pid, idle: status === "idle" || status === "done" };
  }
  return undefined;
}

/** `bash deploy.sh` is a shell too, and would read a command typed into it as its input. */
const atPrompt = (process: ForegroundProcess): boolean =>
  interactiveShellInFront([process]) && process.argv.slice(1).every((arg) => arg.startsWith("-"));

/** An agent stopped with Ctrl+Z leaves its shell in front and keeps its session. A table that cannot be read is doubt. */
async function hasStoppedJob(d: Deps, shell: number | undefined): Promise<boolean> {
  const { code, stdout } = await d.exec("ps", ["-A", "-o", "ppid=,stat="]).catch(() => ({ code: 127, stdout: "" }));
  if (code !== 0 || shell === undefined) return true;
  return stdout.split("\n").some((line) => {
    const [parent, state] = line.trim().split(/\s+/);
    return Number(parent) === shell && state?.startsWith("T");
  });
}

/** `shellInFront` is not enough to type a command: it is also true beside a live agent and for an unread foreground. */
async function bareShell(d: Deps, ref: SessionRef, probe: Probe): Promise<boolean> {
  const { foreground = [], status, rootPid } = probe;
  return (
    foreground.length > 0 &&
    foreground.every(atPrompt) &&
    (ref.runtime !== "herdr" || status === "shell") &&
    !(await hasStoppedJob(d, rootPid))
  );
}

const SETTLE_S = 15;

/**
 * Right after herdr's server starts, a pane is listed before its process can be named, then shows a shell, then
 * whatever starts the agent. Until it holds the role or an idle reopened agent it gets a moment to settle.
 */
export async function heldBy(
  d: Deps,
  rt: SessionRuntime,
  ref: SessionRef,
  isAgent: boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<{ held: Held; cwd: string | undefined }> {
  const settled = (p: Probe): boolean =>
    p.status === "gone" || (isAgent ? isRole(p) || reopened(p)?.idle === true : Boolean(p.foreground?.length));
  let probe = await rt.probe(ref);
  for (let i = 0; ref.runtime === "herdr" && i < SETTLE_S && !settled(probe); i++) {
    await sleep(1_000);
    probe = await rt.probe(ref);
  }
  const cwd = probe.cwd;
  if (probe.status === "gone") return { held: { by: "nobody" }, cwd };
  if (isAgent && isRole(probe)) return { held: { by: "role" }, cwd };
  const stray = isAgent && ref.runtime === "herdr" ? reopened(probe) : undefined;
  if (stray) return { held: stray, cwd };
  return { held: { by: (await bareShell(d, ref, probe)) ? "shell" : "something" }, cwd };
}

/** Waits, for 5 s at most, until a typed command has left the prompt: a second run would find it bare and type again. */
export async function leavesPrompt(
  rt: SessionRuntime,
  ref: SessionRef,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < 20 && (await rt.probe(ref)).foreground?.every(atPrompt) !== false; i++) await sleep(250);
}
