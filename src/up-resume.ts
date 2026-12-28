import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { ORDER, type Opened, roleSession, saveUpState, upLine, upState } from "./cli-up.ts";
import type { Deps } from "./harness.ts";
import { acquire, release } from "./loop-lock.ts";
import { drainForward, moveInbox } from "./migrate-inbox.ts";
import { Refusal } from "./refusal.ts";
import { refFromText, refText } from "./refs.ts";
import { interactiveShellInFront } from "./runtime/foreground.ts";
import { groupId } from "./runtime/group.ts";
import { type CreateSpec, openSession, type Probe, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
import type { Role } from "./store-types.ts";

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

/** `new-conversation`: the role is back, its session was not known. `busy`: see `revived`. */
export type RoleUp = {
  readonly role: Role;
  readonly ref: SessionRef;
  readonly did: "kept" | "opened" | "resumed" | "new-conversation" | "busy";
};

/**
 * When herdr's server comes back it reopens an agent by itself, as `omo --session <file>` and nothing more: no role
 * instructions, no model. Such an agent looks alive and is not the role. The file names its session.
 */
const revived = (probe: Probe): { pid: number | undefined; session: string | undefined } | undefined => {
  const found = probe.foreground?.find(
    ({ argv }) => argv.length === 3 && basename(argv[0] ?? "") === "omo" && argv[1] === "--session",
  );
  return (
    found && {
      pid: found.pid,
      session: /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(found.argv[2] ?? "")?.[1],
    }
  );
};

/**
 * Nothing but shells at a prompt. `shellInFront` is not enough to type a command: it is also true for a shell beside a
 * live agent and for a foreground nobody could read. herdr goes on naming an agent that was suspended.
 */
const bareShell = (ref: SessionRef, { status, foreground = [] }: Probe): boolean =>
  foreground.length > 0 &&
  foreground.every((process) => interactiveShellInFront([process])) &&
  (ref.runtime !== "herdr" || status === "shell");

const SETTLE_S = 15;

/**
 * Right after herdr's server starts it lists a pane whose process it cannot name yet, or whose shell it is about to
 * start the agent in. Neither says what the pane will hold, so it gets a moment to settle.
 */
async function settled(
  rt: SessionRuntime,
  ref: SessionRef,
  isAgent: boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<Probe> {
  let probe = await rt.probe(ref);
  const open = (p: Probe): boolean =>
    p.status !== "gone" &&
    (!p.foreground?.length || (isAgent && (bareShell(ref, p) || (p.status === "working" && revived(p) !== undefined))));
  for (let i = 0; ref.runtime === "herdr" && i < SETTLE_S && open(probe); i++) {
    await sleep(1_000);
    probe = await rt.probe(ref);
  }
  return probe;
}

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
  const path = join(d.store.root, "up.lock");
  const lock = acquire(d, path);
  if ("holder" in lock) throw new Refusal(`another dori up --resume runs in this home (${lock.holder})`);
  try {
    const main = d.runtimes.default;
    const stored = Object.values(d.store.roles()).map((ref) => d.runtimes.for(ref));
    for (const rt of new Set([main, ...stored])) await runtimeUp(rt, sleep);
    const saved = upState(d);
    const cwd = given ?? saved?.cwd ?? process.cwd();
    const sessions = { ...saved?.sessions };
    const record = (role: Role, id: string, refs: readonly (SessionRef | undefined)[]): void => {
      sessions[role] = { id, refs: refs.flatMap((ref) => (ref ? [refText(ref)] : [])) };
      saveUpState(d, { cwd, sessions });
    };
    /** The role is in its new terminal; its messages follow. Every step can be cut off and done again. */
    const settleIn = async (role: Role, id: string | undefined, from: SessionRef | undefined, to: SessionRef) => {
      d.store.setRole(role, to);
      if (from && refText(from) !== refText(to)) {
        await moveInbox(d, from, to, { sleep });
        await drainForward(d, from, to, { sleep });
      }
      if (id !== undefined) record(role, id, [to]);
    };
    const opened: Opened = {};
    const done: RoleUp[] = [];
    for (const role of ORDER) {
      const isAgent = role === "lead" || role === "duty";
      let old = d.store.roles()[role];
      const mine = old && sessions[role]?.refs.includes(refText(old)) ? sessions[role] : undefined;
      if (old && mine && mine.refs.length > 1) {
        old = refFromText(mine.refs.at(-1) ?? "");
        await settleIn(role, mine.id, refFromText(mine.refs[0] ?? ""), old);
      }
      const own = old && d.runtimes.for(old);
      const probe = old && own && (await settled(own, old, isAgent, sleep));
      const stray = isAgent && old?.runtime === "herdr" && probe ? revived(probe) : undefined;
      const bare = old !== undefined && probe !== undefined && bareShell(old, probe);
      let ref = old;
      let did: RoleUp["did"] = stray ? "busy" : "kept";
      if (!ref || !probe || probe.status === "gone" || bare || (stray && probe.status !== "working")) {
        // An omo host session is an agent, not a terminal a role's command can be started in.
        const rt = own && own.kind !== "omo-host" ? own : main;
        const known = stray?.session ?? mine?.id;
        did = !old ? "opened" : isAgent && !known ? "new-conversation" : "resumed";
        const id = isAgent ? (known ?? randomUUID()) : undefined;
        // Written before the agent opens under this id, so a run cut off here still knows it.
        if (id !== undefined) record(role, id, [old]);
        const { spec, command } = roleSession(d, rt, role, cwd, opened, id);
        if (ref && bare) await rt.start(ref, command);
        else {
          ref = old && stray ? await replace(rt, old, stray.pid, spec, command) : await openSession(rt, spec, command);
          if (id !== undefined) record(role, id, [old, ref]);
          await settleIn(role, id, old, ref);
        }
        if (role === "lead" && did === "resumed")
          d.store.enqueue(ref, { at: d.now(), from: "dori-up", text: RESTARTED });
      }
      opened[role] = grouped(d, ref);
      done.push({ role, ref, did });
    }
    return done;
  } finally {
    release(d, lock.nonce, path);
  }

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
