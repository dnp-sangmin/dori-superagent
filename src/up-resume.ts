import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { type Opened, ORDER, roleSession, saveUpState, underUpLock, upLine, upState } from "./cli-up.ts";
import type { Deps } from "./harness.ts";
import { drainForward, moveInbox } from "./migrate-inbox.ts";
import { refFromText, refText } from "./refs.ts";
import { interactiveShellInFront } from "./runtime/foreground.ts";
import { groupId } from "./runtime/group.ts";
import { reopenedSession, turnOver } from "./runtime/herdr/reopened.ts";
import { sessionProcesses, stopLeftovers } from "./runtime/processes.ts";
import { openSession, type Probe, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";
import { WENT_DOWN } from "./went-down.ts";

const RUNTIME_WAIT_S = 60;
const SETTLE_S = 15;
/** How long a runtime gets for one answer: a call that hangs would keep every other role down, and the lock held. */
const ANSWER_MS = 10_000;

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

type Sleep = (ms: number) => Promise<void>;
const look = (rt: SessionRuntime, ref: SessionRef): Promise<Probe> => answersIn(ANSWER_MS, rt.probe(ref));

/** Right after a boot the runtime may not answer yet. Why it still does not after a minute, or undefined once it does. */
async function unreachable(rt: SessionRuntime, sleep: Sleep): Promise<string | undefined> {
  const end = Date.now() + RUNTIME_WAIT_S * 1_000;
  for (let i = 1; ; i++) {
    try {
      await answersIn(ANSWER_MS, rt.list());
      return undefined;
    } catch (e) {
      if (i === 1) console.error(`waiting for ${rt.kind}: ${reasonOf(e)}`);
      if (i >= RUNTIME_WAIT_S || Date.now() >= end) return reasonOf(e);
    }
    await sleep(1_000);
  }
}

/** The command line `dori up` gives each role. */
const RUNS: Readonly<Record<Role, (argv: readonly string[]) => boolean>> = {
  lead: (argv) => argv.includes("--append-system-prompt"),
  duty: (argv) => argv.includes("--append-system-prompt"),
  "duty-loop": (argv) => argv.includes("duty") && argv.includes("--interval"),
  "hourly-loop": (argv) => argv.at(-1) === "loop",
};

/** What a role's terminal holds. `shell`: only a shell. `reopened`: this session, in the bare omo herdr put there. */
type Held = "gone" | "role" | "shell" | "else" | { readonly reopened: string };
async function heldBy(rt: SessionRuntime, ref: SessionRef, role: Role, sleep: Sleep): Promise<Held> {
  // herdr answers before it has its panes back, and one shows a shell before what runs in it: there a look is not enough.
  for (let i = ref.runtime === "herdr" ? SETTLE_S : 1; ; i--) {
    const { status, foreground } = await look(rt, ref);
    if (foreground?.some(({ argv }) => RUNS[role](argv))) return "role";
    const [reopened] = (foreground ?? []).flatMap(({ argv }) => reopenedSession(argv.join(" ")) ?? []);
    if (ref.runtime === "herdr" && reopened) return { reopened };
    if (i <= 1) {
      if (status === "gone") return "gone";
      return foreground?.length && interactiveShellInFront(foreground) ? "shell" : "else";
    }
    await sleep(1_000);
  }
}

/** How many processes hold this session anywhere on the machine: two agents would write one conversation. */
async function holders(d: Deps, id: string): Promise<number> {
  const { code, stdout } = await d.exec("ps", ["-A", "-ww", "-o", "args="]).catch(() => ({ code: 127, stdout: "" }));
  if (code !== 0) throw new Error(`the process table cannot be read, so an agent may still run its session ${id}`);
  return stdout.split("\n").filter((args) => new RegExp(`--session(?:-id)?[ =]\\S*${id}`).test(args)).length;
}

/** Whether a started command runs. A foreground that cannot be read says nothing against it. */
async function runs(rt: SessionRuntime, ref: SessionRef, sleep: Sleep): Promise<boolean> {
  for (let i = 0; ; i++) {
    const { foreground = [] } = await look(rt, ref);
    if (foreground.length > 0 && !interactiveShellInFront(foreground)) return true;
    if (i >= 40) return foreground.length === 0;
    await sleep(250);
  }
}

/** `new-conversation`: the role is back, its session was not known. `left` and `failed` say why. */
export type RoleUp = {
  readonly role: Role;
  readonly ref: SessionRef | undefined;
  readonly did: "kept" | "opened" | "resumed" | "new-conversation" | "left" | "failed";
  readonly why?: string;
};
export type UpResumeOptions = { readonly sleep?: Sleep; readonly isDirectory?: (path: string) => boolean };

/**
 * Opens only the roles whose terminal is gone, or holds what herdr put there after a restart, so it can run at every boot and again at any time. The lead and duty get a
 * recorded session id, so they come back in their own conversation; what waited for them moves to the new session.
 */
export async function upResume(d: Deps, given?: string, opts: UpResumeOptions = {}): Promise<readonly RoleUp[]> {
  const {
    sleep = Bun.sleep,
    isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
  } = opts;
  return await underUpLock(d, async () => {
    const main = d.runtimes.default;
    const used = new Set([main, ...Object.values(d.store.roles()).map((ref) => d.runtimes.for(ref))]);
    const silent = new Map(await Promise.all([...used].map(async (rt) => [rt, await unreachable(rt, sleep)] as const)));
    const saved = upState(d);
    const cwd = given ?? saved?.cwd ?? process.cwd();
    const sessions = { ...saved?.sessions };
    const opened: Opened = {};

    /** What waited for a role follows it to its new terminal; then its session belongs to that one alone. */
    const settleIn = async (role: Role, from: SessionRef | undefined, to: SessionRef): Promise<void> => {
      if (from) {
        await moveInbox(d, from, to, { sleep });
        await drainForward(d, from, to, { sleep });
      }
      const session = sessions[role];
      if (session) sessions[role] = { ...session, refs: [refText(to)] };
      saveUpState(d, { cwd, sessions });
    };

    /** Two terminals on record: a run was cut off, or could not lock the inbox, while the role moved to the last one. */
    const placeOf = (role: Role): SessionRef | undefined => {
      const ref = d.store.roles()[role];
      const refs = sessions[role]?.refs ?? [];
      return ref && refs.length === 2 && refs.includes(refText(ref)) ? refFromText(refs[1] ?? "") : ref;
    };
    // All at once: herdr is given a while for each that seems to be gone.
    const looks = new Map(
      ORDER.map((role) => {
        const ref = placeOf(role);
        const rt = ref && d.runtimes.for(ref);
        if (!rt || silent.get(rt) !== undefined) return [role, undefined] as const;
        return [role, heldBy(rt, ref, role, sleep).catch((e: unknown) => new Error(reasonOf(e)))] as const;
      }),
    );

    const bringUp = async (role: Role): Promise<RoleUp> => {
      const isAgent = role === "lead" || role === "duty";
      const old = placeOf(role);
      const [from, to] = sessions[role]?.refs ?? [];
      if (old && from !== undefined && to === refText(old)) {
        d.store.setRole(role, old);
        await settleIn(role, refFromText(from), old);
      }
      const own = old && d.runtimes.for(old);
      const noAnswer = silent.get(own ?? main);
      if (noAnswer !== undefined) throw new Error(noAnswer);
      const held = (await looks.get(role)) ?? "gone";
      if (held instanceof Error) throw held;
      const mine = sessions[role];
      const reopened =
        old !== undefined && typeof held === "object" && held.reopened === mine?.id && mine.refs.includes(refText(old));
      // The role is not there any more: herdr puts a shell where it was.
      const ended = held === "gone" || (held === "shell" && old?.runtime === "herdr");
      if (old && !ended && !reopened) {
        // A stored role ref has no group; a role opened beside this one needs it.
        const group = old.runtime === "herdr" ? old.id.slice(0, old.id.indexOf(":")) : groupId(d.store.root);
        opened[role] = { ...old, group: old.group ?? group };
        if (held === "role") return { role, ref: old, did: "kept" };
        return { role, ref: old, did: "left", why: "its terminal does not show the role; close it and run this again" };
      }
      // The id belongs to the terminal it was recorded with; without one, to a first start that was cut off.
      const known = (old ? mine?.refs.includes(refText(old)) : mine?.refs.length === 0) ? mine : undefined;
      // omo looks a session up by its directory too: elsewhere the same id is an empty conversation.
      const at = known?.cwd ?? cwd;
      if (!isDirectory(at)) throw new Error(`no directory ${at}`);
      if (known && (await holders(d, known.id)) > (reopened ? 1 : 0))
        throw new Error(`an agent runs its session ${known.id} in another terminal; close that one`);
      const id = known?.id ?? randomUUID();
      const record = (...refs: (SessionRef | undefined)[]): void => {
        if (isAgent) sessions[role] = { id, cwd: at, refs: refs.flatMap((ref) => (ref ? [refText(ref)] : [])) };
        saveUpState(d, { cwd, sessions });
      };
      // Written before the agent opens under this id, so a run that is cut off still knows it.
      record(old);
      // Two agents would write one conversation. Nothing else is closed: a pane id alone does not say whose shell it is.
      if (old && own && reopened) {
        await turnOver(own, old, sleep);
        const run = async (argv: readonly string[]) => {
          const { code, stdout, stderr } = await d.exec(argv[0] ?? "", argv.slice(1));
          return { code, out: stdout, err: stderr };
        };
        const ran = await sessionProcesses(own, run, old);
        await own.close(old, "session");
        // A closed omo takes a moment to end.
        for (let i = 0; known && (await holders(d, known.id)) > 0; i++) {
          if (i >= 30) throw new Error(`the agent that ran its session ${known.id} does not end`);
          await sleep(1_000);
        }
        // What it watched outlives it, and the role starts its monitors again.
        await stopLeftovers(run, ran);
      }
      // An omo host session is an agent, not a terminal a role's command can be started in.
      const rt = own && own.kind !== "omo-host" ? own : main;
      const { spec, command } = roleSession(
        d,
        rt,
        role,
        at,
        opened,
        isAgent ? id : undefined,
        isAgent && known && old ? `[RESTARTED] ${WENT_DOWN}` : undefined,
      );
      const ref = await openSession(rt, spec, command);
      if (!(await runs(rt, ref, sleep))) {
        await rt.close(ref, "session");
        throw new Error("its command ended at once");
      }
      record(old, ref);
      d.store.setRole(role, ref);
      await settleIn(role, old, ref);
      opened[role] = ref;
      return { role, ref, did: !old ? "opened" : isAgent && !known ? "new-conversation" : "resumed" };
    };
    const done: RoleUp[] = [];
    // One role that fails does not keep the others down.
    for (const role of ORDER)
      done.push(
        await bringUp(role).catch((e) => ({
          role,
          ref: d.store.roles()[role],
          did: "failed" as const,
          why: reasonOf(e),
        })),
      );
    return done;
  });
}

/** One line for each role, then the same line `dori up` ends with. False when a role may still be down. */
export function printRoles(d: Deps, done: readonly RoleUp[]): boolean {
  for (const { role, ref, did, why } of done)
    console.log(`${did.toUpperCase()} ${role} ${ref ? refText(ref) : "-"}${why === undefined ? "" : `: ${why}`}`);
  const at = Object.fromEntries(done.flatMap(({ role, ref }) => (ref ? [[role, ref]] : [])));
  console.log(upLine(d, d.runtimes.default.kind, at));
  return !done.some(({ did }) => did === "left" || did === "failed");
}
