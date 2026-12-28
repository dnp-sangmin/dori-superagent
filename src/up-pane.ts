import { basename } from "node:path";
import type { Deps } from "./harness.ts";
import { interactiveShellInFront } from "./runtime/foreground.ts";
import type { ForegroundProcess, Probe, SessionRef, SessionRuntime } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";

/**
 * What a role's old terminal holds. `reopened`: herdr's server reopens an agent by itself when it comes back, as
 * `omo --session <file>` and nothing more. Without the role's instructions and model it looks alive and is not the
 * role. `something`: not surely one of the others.
 */
export type Held =
  | { readonly by: "nobody" | "role" | "shell" | "something" }
  | { readonly by: "reopened"; readonly session: string; readonly pid: number | undefined; readonly idle: boolean };

/** The command line `dori up` gives each role. */
const RUNS: Readonly<Record<Role, (argv: readonly string[]) => boolean>> = {
  lead: (argv) => argv.includes("--append-system-prompt"),
  duty: (argv) => argv.includes("--append-system-prompt"),
  "duty-loop": (argv) => argv.includes("duty") && argv.includes("--interval"),
  "hourly-loop": (argv) => argv.at(-1) === "loop",
};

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

/** How long a runtime gets for an answer: one that hangs would keep every other role down, and the lock held. */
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

const ask = (rt: SessionRuntime, ref: SessionRef): Promise<Probe> => answersIn(ANSWER_MS, rt.probe(ref));

const isRole = (role: Role, { foreground }: Probe): boolean =>
  foreground?.some(({ argv }) => RUNS[role](argv)) === true;
const isAgent = (role: Role): boolean => role === "lead" || role === "duty";

/**
 * herdr's server answers before it has its panes back: one is gone at first, then listed without a process, then shows
 * a shell, maybe with its startup files still running, then whatever starts the agent. Until the terminal holds the role
 * or an idle reopened agent it gets a moment. herdr starts no loop, so for one a prompt seen twice in a row will stay.
 */
export async function settle(
  rt: SessionRuntime,
  ref: SessionRef,
  role: Role,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (ref.runtime !== "herdr") return;
  for (let i = 0, before = false; i < SETTLE_S; i++) {
    const probe = await ask(rt, ref);
    if (isRole(role, probe) || (isAgent(role) && reopened(probe)?.idle)) return;
    const prompt =
      !isAgent(role) &&
      probe.foreground !== undefined &&
      probe.foreground.length > 0 &&
      probe.foreground.every(atPrompt);
    if (prompt && before) return;
    before = prompt;
    await sleep(1_000);
  }
}

export async function heldBy(
  d: Deps,
  rt: SessionRuntime,
  ref: SessionRef,
  role: Role,
): Promise<{ held: Held; cwd: string | undefined }> {
  const probe = await ask(rt, ref);
  const cwd = probe.cwd;
  if (probe.status === "gone") return { held: { by: "nobody" }, cwd };
  if (isRole(role, probe)) return { held: { by: "role" }, cwd };
  const stray = isAgent(role) && ref.runtime === "herdr" ? reopened(probe) : undefined;
  if (stray) return { held: stray, cwd };
  return { held: { by: (await bareShell(d, ref, probe)) ? "shell" : "something" }, cwd };
}

/**
 * The terminal in which herdr reopened this session. After a hard stop its panes come back as it last saved them, so that
 * can be one the role has left since.
 */
export async function reopenedAt(
  rt: SessionRuntime,
  id: string,
): Promise<{ ref: SessionRef; pid: number | undefined; idle: boolean } | undefined> {
  if (rt.kind !== "herdr") return undefined;
  for (const { ref } of await answersIn(ANSWER_MS, rt.list())) {
    const found = reopened(await ask(rt, ref));
    if (found?.session === id) return { ref, pid: found.pid, idle: found.idle };
  }
  return undefined;
}

/** Whether an agent holds this session anywhere on the machine: two of them would write one conversation. */
export async function sessionRuns(d: Deps, id: string): Promise<boolean> {
  const { code, stdout } = await d.exec("ps", ["-A", "-ww", "-o", "args="]).catch(() => ({ code: 127, stdout: "" }));
  if (code !== 0) throw new Error(`the process table cannot be read, so an agent may still run its session ${id}`);
  return stdout.split("\n").some((args) => new RegExp(`--session(?:-id)?[ =]\\S*${id}`).test(args));
}

/**
 * Whether a typed command left the prompt. One that failed at once is back there, and a second run that finds the
 * prompt types again. A foreground that cannot be read says nothing against the command.
 */
export async function leavesPrompt(
  rt: SessionRuntime,
  ref: SessionRef,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    const front = (await ask(rt, ref)).foreground ?? [];
    if (front.length > 0 && !front.every(atPrompt)) return true;
    await sleep(250);
  }
  return !(await ask(rt, ref)).foreground?.length;
}
