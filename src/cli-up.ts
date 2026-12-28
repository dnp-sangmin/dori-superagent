import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shq } from "./delivery.ts";
import { prompt, type Deps } from "./harness.ts";
import { acquire, release } from "./loop-lock.ts";
import { drainForward, moveInbox } from "./migrate-inbox.ts";
import { Refusal } from "./refusal.ts";
import { refText } from "./refs.ts";
import { leadPrompt, leadAgent } from "./lead-profile.ts";
import { groupId } from "./runtime/group.ts";
import { type CreateSpec, openSession, type SessionRef, type SessionRuntime } from "./runtime/types.ts";
import { RuntimeChoiceError } from "./runtime/select.ts";
import type { Role } from "./store-types.ts";

function renderPrompt(d: Deps, name: string): string {
  const dir = join(d.store.root, "prompts");
  mkdirSync(dir, { recursive: true });
  const src = name === "lead.md" ? leadPrompt(d) : prompt(name, { dori: d.doriCmd });
  const out = join(dir, name);
  writeFileSync(out, src);
  return out;
}

/** In opening order: a later role sits beside or below an earlier one. */
const ORDER = ["lead", "duty", "duty-loop", "hourly-loop"] as const satisfies readonly Role[];
type Opened = Partial<Record<Role, SessionRef>>;

/** What `role` is opened with, given the roles already open. `sessionId`: the agent session to continue, or to create under that id. */
function roleSession(
  d: Deps,
  rt: SessionRuntime,
  role: Role,
  cwd: string,
  opened: Opened,
  sessionId?: string,
): { spec: CreateSpec; command: string } {
  const env = { DORI_HOME: d.store.root };
  const session = sessionId === undefined ? "" : ` --session-id ${shq(sessionId)}`;
  const agent = (name: string) =>
    `${name === "lead.md" ? leadAgent(d) : d.agentCmd}${session} --append-system-prompt ${shq(renderPrompt(d, name))}`;
  // herdr ignores the group of a workspace-root session and reports the new workspace as the lead ref's group.
  if (role === "lead")
    return {
      spec: { name: "dori", role, container: "workspace-root", cwd, env: {}, group: groupId(d.store.root) },
      command: agent("lead.md"),
    };
  const group = opened.lead?.group;
  const inGroup = group === undefined ? {} : { group };
  if (role === "duty")
    return { spec: { name: "duty", role, container: "tab", cwd, env, ...inGroup }, command: agent("duty.md") };
  const near = role === "duty-loop" ? opened.duty : opened["duty-loop"];
  const place = near?.runtime === rt.kind ? { container: "split-below" as const, near } : { container: "tab" as const };
  if (role === "duty-loop")
    return {
      spec: { name: "duty-loop", role, ...place, cwd, env, ...inGroup },
      command: `${d.doriCmd} duty --interval 60`,
    };
  const hourlyEnv = rt.kind === "herdr" && group !== undefined ? { ...env, HERDR_WORKSPACE_ID: group } : env;
  return {
    spec: { name: "hourly-loop", role, ...place, cwd, env: hourlyEnv, ...inGroup },
    command: `${d.doriCmd} loop`,
  };
}

const upLine = (d: Deps, kind: string, at: Opened): string => {
  const show = (role: Role) => (at[role] ? refText(at[role]) : "-");
  return `UP runtime=${kind} lead=${show("lead")} duty=${show("duty")} loop=${show("duty-loop")} hourly=${show("hourly-loop")} home=${d.store.root}`;
};

/**
 * Opens lead, duty, the duty loop and the hourly loop on the selected runtime and registers all four roles. herdr: the
 * lead is a new workspace's root pane, duty a tab in it, the loops splits below duty. hc: four terminals labelled with
 * this home's group.
 */
export async function up(d: Deps, cwd: string): Promise<void> {
  const rt = d.runtimes.default;
  const opened: Opened = {};
  for (const role of ORDER) {
    const { spec, command } = roleSession(d, rt, role, cwd, opened);
    const ref = await openSession(rt, spec, command);
    d.store.setRole(role, ref);
    opened[role] = ref;
  }
  console.log(upLine(d, rt.kind, opened));
}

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
      await sleep(1_000);
    }
}

/** Where the roles work, and the lead's and duty's own agent sessions. */
type UpState = { readonly cwd: string; readonly sessions: Readonly<Record<"lead" | "duty", string>> };

/** A stored role ref has no group; a role opened beside this one needs it. */
const grouped = (d: Deps, ref: SessionRef): SessionRef => ({
  ...ref,
  group: ref.group ?? (ref.runtime === "herdr" ? ref.id.slice(0, ref.id.indexOf(":")) : groupId(d.store.root)),
});

/**
 * Opens only the roles that are down, so it can run at every boot and again at any time. The lead and duty get a
 * recorded session id, so they come back in their own conversation; what waited for them moves to the new session.
 */
export async function upResume(
  d: Deps,
  given: string | undefined,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<void> {
  const path = join(d.store.root, "up.lock");
  const lock = acquire(d, path);
  if ("holder" in lock) throw new Refusal(`another dori up --resume runs in this home (${lock.holder})`);
  try {
    await runtimeUp(d.runtimes.default, sleep);
    const file = join(d.store.root, "up.json");
    const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as UpState) : undefined;
    const cwd = given ?? saved?.cwd ?? process.cwd();
    const sessions = { lead: randomUUID(), duty: randomUUID(), ...saved?.sessions };
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ cwd, sessions } satisfies UpState, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    const roles = d.store.roles();
    const opened: Opened = {};
    for (const role of ORDER) {
      const old = roles[role];
      const rt = old ? d.runtimes.for(old) : d.runtimes.default;
      const probe = old && (await rt.probe(old));
      // A terminal can outlive its program. A foreground that could not be read is doubt, not an empty terminal.
      const bare = probe?.shellInFront === true && probe.foreground !== undefined;
      let ref = old;
      let did = "KEPT";
      if (!ref || probe?.status === "gone" || bare) {
        const agent = role === "lead" || role === "duty" ? sessions[role] : undefined;
        const { spec, command } = roleSession(d, rt, role, cwd, opened, agent);
        if (ref && bare) await rt.start(ref, command);
        else {
          ref = await openSession(rt, spec, command);
          d.store.setRole(role, ref);
          if (old && refText(old) !== refText(ref)) {
            await moveInbox(d, old, ref, { sleep });
            await drainForward(d, old, ref, { sleep });
          }
        }
        // A session opened by a plain `up` has no recorded id: its role is back, its conversation is not.
        did = !old ? "OPENED" : agent && !saved ? "OPENED-NEW-CONVERSATION" : "RESUMED";
        if (role === "lead" && did === "RESUMED")
          d.store.enqueue(ref, { at: d.now(), from: "dori-up", text: RESTARTED });
      }
      opened[role] = grouped(d, ref);
      console.log(`${did} ${role} ${refText(ref)}`);
    }
    console.log(upLine(d, d.runtimes.default.kind, opened));
  } finally {
    release(d, lock.nonce, path);
  }
}

/** The runtime line first (a runtime that cannot be chosen is shown, not thrown; a bad setting still throws). */
function runtimeLine(d: Deps): string {
  try {
    const c = d.choice();
    return `RUNTIME ${c.kind} (from ${c.source})`;
  } catch (e) {
    if (e instanceof RuntimeChoiceError) return `RUNTIME unset: ${e.message}`;
    throw e;
  }
}

export function status(d: Deps): void {
  console.log(runtimeLine(d));
  const roles = d.store.roles();
  const show = (ref: SessionRef | undefined) => (ref ? refText(ref) : "-");
  console.log(`lead=${show(roles.lead)} duty=${show(roles.duty)} home=${d.store.root}`);
  for (const l of d.store.lanes()) {
    const last = l.log.at(-1);
    const age = Math.round((d.now() - l.lastActivityAt) / 60_000);
    console.log(
      `${l.key.padEnd(24)} ${l.status.padEnd(8)} ${l.sessionRef.runtime.padEnd(5)} ${refText(l.sessionRef).padEnd(14)} active ${age}m ago  ${last ? `${last.kind}: ${last.text.slice(0, 60)}` : ""}`,
    );
  }
}
