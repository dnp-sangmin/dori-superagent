import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ORDER, type Opened, roleSession, upLine } from "./cli-up.ts";
import type { Deps } from "./harness.ts";
import { acquire, release } from "./loop-lock.ts";
import { drainForward, moveInbox } from "./migrate-inbox.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import { groupId } from "./runtime/group.ts";
import { openSession, type Probe, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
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

/** Where the roles work, and the lead's and duty's own agent sessions. */
type UpState = { readonly cwd: string; readonly sessions: Partial<Record<Role, string>> };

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

const SETTLE_S = 15;

/**
 * Right after herdr's server starts it lists a pane whose process it cannot name yet, or whose shell it is about to
 * start the agent in. Neither says what the pane will hold, so an agent's pane gets a moment to settle.
 */
async function settled(rt: SessionRuntime, ref: SessionRef, sleep: (ms: number) => Promise<void>): Promise<Probe> {
  let probe = await rt.probe(ref);
  const open = (p: Probe): boolean =>
    p.status !== "gone" &&
    (p.foreground === undefined || p.shellInFront === true || (p.status === "working" && revived(p) !== undefined));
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
    await runtimeUp(d.runtimes.default, sleep);
    const file = join(d.store.root, "up.json");
    const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as UpState) : undefined;
    const cwd = given ?? saved?.cwd ?? process.cwd();
    const known = { ...saved?.sessions };
    const roles = d.store.roles();
    const opened: Opened = {};
    const done: RoleUp[] = [];
    for (const role of ORDER) {
      const old = roles[role];
      const rt = old ? d.runtimes.for(old) : d.runtimes.default;
      const isAgent = role === "lead" || role === "duty";
      const probe = old && (isAgent ? await settled(rt, old, sleep) : await rt.probe(old));
      // A terminal can outlive its program. A foreground that could not be read is doubt, not an empty terminal.
      const bare = probe?.shellInFront === true && probe.foreground !== undefined;
      const stray = isAgent && old?.runtime === "herdr" && probe ? revived(probe) : undefined;
      let ref = old;
      let did: RoleUp["did"] = stray ? "busy" : "kept";
      if (!ref || !probe || probe.status === "gone" || bare || (stray && probe.status !== "working")) {
        if (stray?.session) known[role] = stray.session;
        did = !old ? "opened" : isAgent && !known[role] ? "new-conversation" : "resumed";
        // Written before the agent opens under this id, so a run cut off here still knows it.
        if (isAgent) {
          known[role] ??= randomUUID();
          writeFileSync(`${file}.tmp`, `${JSON.stringify({ cwd, sessions: known } satisfies UpState, null, 2)}\n`);
          renameSync(`${file}.tmp`, file);
        }
        const { spec, command } = roleSession(d, rt, role, cwd, opened, isAgent ? known[role] : undefined);
        if (ref && bare) await rt.start(ref, command);
        else {
          if (old && stray) {
            // The new pane first: closing the last one of a workspace closes the workspace. The old agent has to be gone
            // before the new one opens the same session.
            ref = await rt.create(spec);
            await rt.close(old, "session");
            for (let i = 0; stray.pid !== undefined && alive(stray.pid); i++) {
              if (i >= 40) throw new Error(`${role}: the agent herdr reopened (pid ${stray.pid}) does not end`);
              await sleep(250);
            }
            await rt.start(ref, command);
          } else ref = await openSession(rt, spec, command);
          d.store.setRole(role, ref);
          if (old && refText(old) !== refText(ref)) {
            await moveInbox(d, old, ref, { sleep });
            await drainForward(d, old, ref, { sleep });
          }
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
}

/** One line for each role, then the same line `dori up` ends with. */
export function printRoles(d: Deps, done: readonly RoleUp[]): void {
  for (const { role, ref, did } of done)
    console.log(
      `${did.toUpperCase()} ${role} ${refText(ref)}${did === "busy" ? ": herdr reopened it without its instructions; run this again when it is idle" : ""}`,
    );
  console.log(upLine(d, d.runtimes.default.kind, Object.fromEntries(done.map((r) => [r.role, r.ref]))));
}
