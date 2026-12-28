import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  ORDER,
  type Opened,
  roleSession,
  saveUpState,
  underUpLock,
  upLine,
  upState,
  type AgentSession,
} from "./cli-up.ts";
import { shq } from "./delivery.ts";
import type { Deps } from "./harness.ts";
import { drainForward, moveInbox } from "./migrate-inbox.ts";
import { refFromText, refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { type CreateSpec, openSession, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";
import { heldBy, leavesPrompt, reopenedAt, sessionRuns, settle } from "./up-pane.ts";

const RUNTIME_WAIT_S = 60;
const RESTARTED =
  "[RESTARTED] Your terminal or this machine restarted, and your session was continued. Monitors and background " +
  "commands you had are gone: arm them again, then check the lanes.";

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function answersIn(ms: number, call: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1_000} s`)), ms);
  });
  try {
    await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Right after a boot the runtime may not answer yet. Why it still does not after a minute, or undefined once it does.
 * A list that fails is no word that every session is gone.
 */
async function unreachable(rt: SessionRuntime, sleep: (ms: number) => Promise<void>): Promise<string | undefined> {
  const end = Date.now() + RUNTIME_WAIT_S * 1_000;
  for (let i = 1; ; i++) {
    try {
      await answersIn(10_000, rt.list());
      return undefined;
    } catch (e) {
      if (i === 1) console.error(`waiting for ${rt.kind}: ${reasonOf(e)}`);
      if (i >= RUNTIME_WAIT_S || Date.now() >= end) return reasonOf(e);
    }
    await sleep(1_000);
  }
}

/** A stored role ref has no group; a role opened beside this one needs it. */
const grouped = (d: Deps, ref: SessionRef): SessionRef => ({
  ...ref,
  group: ref.group ?? (ref.runtime === "herdr" ? ref.id.slice(0, ref.id.indexOf(":")) : groupId(d.store.root)),
});

/**
 * `new-conversation`: the role is back, its session was not known. `busy`: herdr reopened it, and it works. `unsure`:
 * kept, but what its terminal holds was not recognised. `unreachable` and `failed` say why.
 */
export type RoleUp = {
  readonly role: Role;
  readonly ref: SessionRef | undefined;
  readonly did: "kept" | "opened" | "resumed" | "new-conversation" | "busy" | "unsure" | "unreachable" | "failed";
  readonly why?: string;
};

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const directory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

export type UpResumeOptions = {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly alive?: (pid: number) => boolean;
  readonly isDirectory?: (path: string) => boolean;
};

/**
 * Opens only the roles that are down, so it can run at every boot and again at any time. The lead and duty get a
 * recorded session id, so they come back in their own conversation; what waited for them moves to the new session.
 */
export async function upResume(d: Deps, given?: string, opts: UpResumeOptions = {}): Promise<readonly RoleUp[]> {
  const { sleep = Bun.sleep, alive = running, isDirectory = directory } = opts;
  return await underUpLock(d, async () => {
    const main = d.runtimes.default;
    const used = new Set([main, ...Object.values(d.store.roles()).map((ref) => d.runtimes.for(ref))]);
    const silent = new Map(await Promise.all([...used].map(async (rt) => [rt, await unreachable(rt, sleep)] as const)));
    const saved = upState(d);
    const cwd = given ?? saved?.cwd ?? process.cwd();
    const sessions = { ...saved?.sessions };
    const record = (role: Role, session: AgentSession, refs: readonly (SessionRef | undefined)[]): void => {
      sessions[role] = { ...session, refs: refs.flatMap((ref) => (ref ? [refText(ref)] : [])) };
      saveUpState(d, { cwd, sessions });
    };
    /** The role is in its new terminal; its messages follow. Every step can be cut off and done again. */
    const settleIn = async (
      role: Role,
      session: AgentSession | undefined,
      from: SessionRef | undefined,
      to: SessionRef,
    ): Promise<void> => {
      d.store.setRole(role, to);
      if (from && refText(from) !== refText(to)) {
        await moveInbox(d, from, to, { sleep });
        await drainForward(d, from, to, { sleep });
      }
      if (session) record(role, session, [to]);
    };
    /** Where the role is; a move that was cut off had already opened its last terminal. */
    const placeOf = (role: Role): SessionRef | undefined => {
      const ref = d.store.roles()[role];
      const refs = sessions[role]?.refs ?? [];
      return ref && refs.includes(refText(ref)) ? refFromText(refs.at(-1) ?? "") : ref;
    };
    await Promise.all(
      ORDER.map(async (role) => {
        const ref = placeOf(role);
        if (ref === undefined || silent.get(d.runtimes.for(ref)) !== undefined) return;
        // A probe that fails fails again below, where it is said.
        await settle(d.runtimes.for(ref), ref, role, sleep).catch(() => {});
      }),
    );
    const opened: Opened = {};
    const open = async (role: Role): Promise<RoleUp> => {
      const isAgent = role === "lead" || role === "duty";
      let old = d.store.roles()[role];
      // Without a terminal the id is that of a first start that was cut off.
      const mine = (old ? sessions[role]?.refs.includes(refText(old)) : sessions[role]?.refs.length === 0)
        ? sessions[role]
        : undefined;
      if (old && mine && mine.refs.length > 1) {
        old = placeOf(role) ?? old;
        await settleIn(role, mine, refFromText(mine.refs[0] ?? ""), old);
      }
      const own = old && d.runtimes.for(old);
      const noAnswer = silent.get(own ?? main);
      if (noAnswer !== undefined) return { role, ref: old, did: "unreachable", why: noAnswer };
      const { held, cwd: paneCwd } =
        old && own ? await heldBy(d, own, old, role) : { held: { by: "nobody" } as const, cwd: undefined };
      const stray = held.by === "reopened" ? held : undefined;
      let ref = old;
      let did: RoleUp["did"] = stray ? "busy" : held.by === "something" ? "unsure" : "kept";
      if (!ref || held.by === "nobody" || held.by === "shell" || stray?.idle) {
        // An omo host session is an agent, not a terminal a role's command can be started in.
        const rt = own && own.kind !== "omo-host" ? own : main;
        const known = stray?.session ?? mine?.id;
        did = !old ? "opened" : isAgent && !known ? "new-conversation" : "resumed";
        // omo looks a session up by its directory too: elsewhere the same id is an empty conversation.
        const at = (known === mine?.id ? mine?.cwd : paneCwd) ?? cwd;
        if (!isDirectory(at)) throw new Error(`no directory ${at}`);
        const session = isAgent ? { id: known ?? randomUUID(), cwd: at } : undefined;
        // Never a second agent on one conversation: the one herdr reopened, here or in another terminal, makes room first.
        const busy = known !== undefined && !stray && (await sessionRuns(d, known));
        const other = old && stray ? { ref: old, ...stray } : busy ? await reopenedAt(rt, known) : undefined;
        if (busy && !other) throw new Error(`an agent runs its session ${known} in another terminal; close that one`);
        if (other && !other.idle) return { role, ref: other.ref, did: "busy" };
        // Written before the agent opens under this id, so a run cut off here still knows it.
        if (session) record(role, session, [old]);
        const { spec, command } = roleSession(d, rt, role, at, opened, session?.id);
        // Queued before the steps that can fail: the next run finds the lead at work and would not think of it.
        const tell = (to: SessionRef): void => {
          const told = [to, old].some((at) => at && d.store.queued(at).some(({ text }) => text === RESTARTED));
          if (role === "lead" && did === "resumed" && !told)
            d.store.enqueue(to, { at: d.now(), from: "dori-up", text: RESTARTED });
        };
        if (ref && held.by === "shell" && !other) {
          tell(ref);
          await rt.start(ref, paneCwd === at ? command : `cd ${shq(at)} && ${command}`);
        } else {
          ref = other ? await replace(rt, other.ref, other.pid, spec, command) : await openSession(rt, spec, command);
          tell(ref);
          if (session) record(role, session, [old, ref]);
          await settleIn(role, session, old, ref);
        }
        if (!(await leavesPrompt(rt, ref, sleep)))
          throw new Error(
            `its command is not running: ${refText(ref)} is at its shell prompt; look there for the reason`,
          );
      }
      opened[role] = grouped(d, ref);
      return { role, ref, did };
    };
    const done: RoleUp[] = [];
    // One role that fails does not keep the others down.
    for (const role of ORDER)
      done.push(
        await open(role).catch((e) => ({ role, ref: d.store.roles()[role], did: "failed" as const, why: reasonOf(e) })),
      );
    return done;
  });

  /** The new pane first: closing the last one of a workspace closes the workspace. */
  async function replace(
    rt: SessionRuntime,
    old: SessionRef,
    pid: number | undefined,
    spec: CreateSpec,
    command: string,
  ): Promise<SessionRef> {
    const ref = await rt.create(spec);
    try {
      await rt.close(old, "session");
      // Two agents must not hold one session.
      for (let i = 0; pid !== undefined && alive(pid); i++) {
        if (i >= 40) throw new Error(`the agent herdr reopened in ${refText(old)} (pid ${pid}) does not end`);
        await sleep(250);
      }
      await rt.start(ref, command);
      return ref;
    } catch (e) {
      await rt.close(ref, "session");
      throw e;
    }
  }
}

const HINT: Partial<Record<RoleUp["did"], string>> = {
  busy: "herdr reopened it without its instructions; run this again when it is idle",
  unsure: "not recognised as the role; look at it, and close it if it is not",
};

/** One line for each role, then the same line `dori up` ends with. False when a role may still be down. */
export function printRoles(d: Deps, done: readonly RoleUp[]): boolean {
  for (const { role, ref, did, why = HINT[did] } of done)
    console.log(`${did.toUpperCase()} ${role} ${ref ? refText(ref) : "-"}${why === undefined ? "" : `: ${why}`}`);
  const at = Object.fromEntries(done.flatMap(({ role, ref }) => (ref ? [[role, ref]] : [])));
  console.log(upLine(d, d.runtimes.default.kind, at));
  return !done.some(({ did }) => did === "unreachable" || did === "failed");
}
