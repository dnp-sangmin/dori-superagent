import { randomUUID } from "node:crypto";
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
import { heldBy } from "./up-pane.ts";

const RUNTIME_WAIT_S = 60;
const RESTARTED =
  "[RESTARTED] Your terminal or this machine restarted, and your session was continued. Monitors and background " +
  "commands you had are gone: arm them again, then check the lanes.";

/** Right after a boot the runtime may not answer yet. A list that fails is no word that every session is gone. */
async function runtimeUp(rt: SessionRuntime, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let i = 1; ; i++)
    try {
      await rt.list();
      return;
    } catch (e) {
      if (i >= RUNTIME_WAIT_S) throw e;
      if (i === 1) console.error(`waiting for ${rt.kind}: ${e instanceof Error ? e.message : String(e)}`);
      await sleep(1_000);
    }
}

/** A stored role ref has no group; a role opened beside this one needs it. */
const grouped = (d: Deps, ref: SessionRef): SessionRef => ({
  ...ref,
  group: ref.group ?? (ref.runtime === "herdr" ? ref.id.slice(0, ref.id.indexOf(":")) : groupId(d.store.root)),
});

/** `new-conversation`: the role is back, its session was not known. `busy`: herdr reopened it, and it works. */
export type RoleUp = {
  readonly role: Role;
  readonly ref: SessionRef;
  readonly did: "kept" | "opened" | "resumed" | "new-conversation" | "busy";
};

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type UpResumeOptions = {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly alive?: (pid: number) => boolean;
};

/**
 * Opens only the roles that are down, so it can run at every boot and again at any time. The lead and duty get a
 * recorded session id, so they come back in their own conversation; what waited for them moves to the new session.
 */
export async function upResume(d: Deps, given?: string, opts: UpResumeOptions = {}): Promise<readonly RoleUp[]> {
  const { sleep = Bun.sleep, alive = running } = opts;
  return await underUpLock(d, async () => {
    const main = d.runtimes.default;
    const stored = Object.values(d.store.roles()).map((ref) => d.runtimes.for(ref));
    for (const rt of new Set([main, ...stored])) await runtimeUp(rt, sleep);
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
    const opened: Opened = {};
    const done: RoleUp[] = [];
    for (const role of ORDER) {
      const isAgent = role === "lead" || role === "duty";
      let old = d.store.roles()[role];
      const mine = old && sessions[role]?.refs.includes(refText(old)) ? sessions[role] : undefined;
      if (old && mine && mine.refs.length > 1) {
        old = refFromText(mine.refs.at(-1) ?? "");
        await settleIn(role, mine, refFromText(mine.refs[0] ?? ""), old);
      }
      const own = old && d.runtimes.for(old);
      const { held, cwd: paneCwd } =
        old && own ? await heldBy(d, own, old, isAgent, sleep) : { held: { by: "nobody" } as const, cwd: undefined };
      const stray = held.by === "reopened" ? held : undefined;
      let ref = old;
      let did: RoleUp["did"] = stray ? "busy" : "kept";
      if (!ref || held.by === "nobody" || held.by === "shell" || stray?.idle) {
        // An omo host session is an agent, not a terminal a role's command can be started in.
        const rt = own && own.kind !== "omo-host" ? own : main;
        const known = stray?.session ?? mine?.id;
        did = !old ? "opened" : isAgent && !known ? "new-conversation" : "resumed";
        // omo looks a session up by its directory too: elsewhere the same id is an empty conversation.
        const at = (known === mine?.id ? mine?.cwd : paneCwd) ?? cwd;
        const session = isAgent ? { id: known ?? randomUUID(), cwd: at } : undefined;
        // Written before the agent opens under this id, so a run cut off here still knows it.
        if (session) record(role, session, [old]);
        const { spec, command } = roleSession(d, rt, role, at, opened, session?.id);
        if (ref && held.by === "shell")
          await rt.start(ref, paneCwd === undefined || paneCwd === at ? command : `cd ${shq(at)} && ${command}`);
        else {
          ref = old && stray ? await replace(rt, old, stray.pid, spec, command) : await openSession(rt, spec, command);
          if (session) record(role, session, [old, ref]);
          await settleIn(role, session, old, ref);
        }
        if (role === "lead" && did === "resumed")
          d.store.enqueue(ref, { at: d.now(), from: "dori-up", text: RESTARTED });
      }
      opened[role] = grouped(d, ref);
      done.push({ role, ref, did });
    }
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

/** One line for each role, then the same line `dori up` ends with. */
export function printRoles(d: Deps, done: readonly RoleUp[]): void {
  for (const { role, ref, did } of done)
    console.log(
      `${did.toUpperCase()} ${role} ${refText(ref)}${did === "busy" ? ": herdr reopened it without its instructions; run this again when it is idle" : ""}`,
    );
  console.log(upLine(d, d.runtimes.default.kind, Object.fromEntries(done.map((r) => [r.role, r.ref]))));
}
