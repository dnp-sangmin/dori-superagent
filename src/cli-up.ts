import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shq } from "./delivery.ts";
import { prompt, type Deps } from "./harness.ts";
import { acquire, release } from "./loop-lock.ts";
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
export const ORDER = ["lead", "duty", "duty-loop", "hourly-loop"] as const satisfies readonly Role[];
export type Opened = Partial<Record<Role, SessionRef>>;

/** What `role` is opened with, given the roles already open. `sessionId`: the agent session to continue, or to create under that id. `word`: what it is told first. */
export function roleSession(
  d: Deps,
  rt: SessionRuntime,
  role: Role,
  cwd: string,
  opened: Opened,
  sessionId?: string,
  word?: string,
): { spec: CreateSpec; command: string } {
  const env = { DORI_HOME: d.store.root };
  const session = sessionId === undefined ? "" : ` --session-id ${shq(sessionId)}`;
  const told = word === undefined ? "" : ` -- ${shq(word)}`;
  const agent = (name: string) =>
    `${name === "lead.md" ? leadAgent(d) : d.agentCmd}${session} --append-system-prompt ${shq(renderPrompt(d, name))}${told}`;
  // herdr ignores the group of a workspace-root session and reports the new workspace as the lead ref's group.
  if (role === "lead")
    return {
      spec: { name: "dori", role, container: "workspace-root", cwd, env: {}, group: groupId(d.store.root) },
      command: agent("lead.md"),
    };
  // On another runtime the lead's group names nothing: hc has this home's label, herdr picks the workspace itself.
  const group =
    opened.lead?.runtime === rt.kind ? opened.lead.group : rt.kind === "hc" ? groupId(d.store.root) : undefined;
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

export const upLine = (d: Deps, kind: string, at: Opened): string => {
  const show = (role: Role) => (at[role] ? refText(at[role]) : "-");
  return `UP runtime=${kind} lead=${show("lead")} duty=${show("duty")} loop=${show("duty-loop")} hourly=${show("hourly-loop")} home=${d.store.root}`;
};

export type AgentSession = { readonly id: string; readonly cwd: string };
/**
 * For `dori up --resume`: where the roles work, and the agent session of the lead and duty. `refs`: the terminals that
 * session belongs to, two of them while it moves from the first to the last. A role that sits anywhere else was opened
 * by something else, and the id is not its own.
 */
export type UpState = {
  readonly cwd: string;
  /** `unopened`: the id was written down for a start that has not succeeded yet. */
  readonly sessions: Partial<
    Record<Role, AgentSession & { readonly refs: readonly string[]; readonly unopened?: true }>
  >;
};
const upFile = (d: Deps): string => join(d.store.root, "up.json");
export const upState = (d: Deps): UpState | undefined =>
  existsSync(upFile(d)) ? (JSON.parse(readFileSync(upFile(d), "utf8")) as UpState) : undefined;
export function saveUpState(d: Deps, state: UpState): void {
  writeFileSync(`${upFile(d)}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${upFile(d)}.tmp`, upFile(d));
}

/** One `dori up`, with or without `--resume`, at a time: two would open the roles twice. */
export async function underUpLock<T>(d: Deps, body: () => Promise<T>): Promise<T> {
  const path = join(d.store.root, "up.lock");
  const lock = acquire(d, path);
  if ("holder" in lock) throw new Refusal(`another dori up runs in this home (${lock.holder})`);
  try {
    return await body();
  } finally {
    release(d, lock.nonce, path);
  }
}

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
  saveUpState(d, { cwd, sessions: {} });
  console.log(upLine(d, rt.kind, opened));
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
