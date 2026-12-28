import { resolve } from "node:path";

import { type CreateSpec, formatRef, type SessionRef, type SessionRuntime } from "../../../../src/runtime/types.ts";
import { configPath, fill } from "./config.ts";
import { type FlowDeps, openedFor } from "./done-flow.ts";
import { quoteForPane } from "./launch-footer.ts";
import { type Lane, sessionFields, sessionOf, statusOf } from "./registry.ts";
import { CLOSABLE, type Found, installed, isBare, processes, runningAs } from "./restore-plan.ts";
import { iso, runtimesOf } from "./run.ts";
import { resolveSession } from "./session-id.ts";
import { laneLaunchEnv } from "./slack-token.ts";

const POLL_MS = 2_000;
const TRIES = 15;

/** The lane as it is now: a batch can come minutes after the plan, and a close or a pause in between holds. */
const current = async ({ registry }: FlowDeps, { lane, ref }: Found): Promise<Lane> => {
  const now = await registry.read(lane.key);
  if (!now || statusOf(now) === "closed") throw new Error("was closed meanwhile");
  if (statusOf(now) !== statusOf(lane)) throw new Error(`is ${statusOf(now)} by now`);
  if (!now.sessionRef || formatRef(now.sessionRef) !== formatRef(ref))
    throw new Error("moved to another terminal meanwhile");
  return now;
};

/**
 * An omo that herdr brought back starts its monitors again and is told of them, so one that was idle a moment ago is
 * often in a turn of a few seconds. Half a minute is given for it to end; a longer turn is work, and is not cut off.
 */
const turnOver = async (deps: FlowDeps, ref: SessionRef): Promise<void> => {
  for (let i = 0; ; i++) {
    const { status } = await runtimesOf(deps).for(ref).probe(ref);
    if (CLOSABLE.has(status)) return;
    if (i >= TRIES) throw new Error(`the omo herdr reopened in ${formatRef(ref)} is ${status}`);
    await deps.clock.sleep(POLL_MS);
  }
};

/**
 * Closes the lane's old terminal when it holds the bare omo or only a shell. herdr keeps its ids over a restart and brings
 * the agents back one after another, so the old pane goes before the session is opened. hc hands old ids out again: there
 * only a terminal labelled as this lane's is touched, left by a run that was cut off before it started the agent.
 */
const clearOld = async (deps: FlowDeps, { lane, ref, session }: Found): Promise<void> => {
  const { run, config, registry } = deps;
  const rts = runtimesOf(deps);
  if (!(await installed(run, ref))) return;
  if (ref.runtime !== "herdr" && (await openedFor(run, ref)) !== lane.key) return;
  const seen = await rts.for(ref).probe(ref);
  if (seen.status === "gone") return;
  const table = await processes(run);
  const cwd = lane.cwd ?? config.defaultCwd;
  const hit = await resolveSession(ref, cwd, table, { run, rts, sessionsDir: config.sessionsDir });
  const at = formatRef(ref);
  const bare = hit.id === session && isBare(ref, table, hit.pid);
  if (hit.id === session && !bare) throw new Error(`its session runs in ${at} by now`);
  const claimed = (await registry.scan()).lanes.some(
    (l) => l.key !== lane.key && statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === at,
  );
  if (ref.id === config.leadPane || claimed) {
    if (bare) throw new Error(`its session runs in ${at}, which is also the lead's or another lane's`);
    return;
  }
  if (bare) {
    await turnOver(deps, ref);
    const other = runningAs(await processes(run), lane, session, hit.pid);
    if (other) throw new Error(`its session is open as pid ${other.pid} too, not only in ${at}`);
  } else if (!seen.shellInFront || seen.foreground === undefined) throw new Error(`something else runs in ${at}`);
  await rts.for(ref).close(ref);
};

/** Waits until no process holds the session: an omo whose pane was just closed takes a moment to end. */
const untilFree = async ({ run, clock }: FlowDeps, { lane, session }: Found): Promise<void> => {
  for (let i = 0; ; i++) {
    const other = runningAs(await processes(run), lane, session);
    if (!other) return;
    if (i >= TRIES) throw new Error(`its session is open as pid ${other.pid}`);
    await clock.sleep(POLL_MS);
  }
};

/**
 * A new terminal whose id no other lane's record names, nor the config as the lead's. hc counts from the start again after a
 * restart, so the first ids it gives are those of lanes that are paused, done or not opened yet: with one of them this lane
 * would get what is sent to that lane, and be closed with it. The terminals that got such an id are held until one is free.
 */
const createFree = async (
  { registry, config }: FlowDeps,
  runtime: SessionRuntime,
  spec: CreateSpec & { readonly name: string },
): Promise<SessionRef> => {
  const { lanes } = await registry.scan();
  const others = lanes
    .filter((l) => l.key !== spec.name && statusOf(l) !== "closed")
    .flatMap((l) => sessionOf(l) ?? []);
  const named = new Set(others.map(formatRef));
  const held: SessionRef[] = [];
  try {
    for (;;) {
      const ref = await runtime.create(spec);
      if (!named.has(formatRef(ref)) && ref.id !== config.leadPane) return ref;
      held.push(ref);
      if (held.length > named.size + 1)
        throw new Error(`every new terminal gets an id that is taken, last ${formatRef(ref)}`);
    }
  } finally {
    for (const ref of held) await runtime.close(ref, "container");
  }
};

/** Opens the lane's session in a new terminal with the lane's own command, and writes that down before the agent starts. */
export const openLane = async (
  deps: FlowDeps & { readonly launchEnv?: () => Record<string, string> },
  runtime: SessionRuntime,
  found: Found,
): Promise<SessionRef> => {
  const { config, clock, registry } = deps;
  const { model = config.defaultModel, key, cwd = config.defaultCwd } = await current(deps, found);
  const env = {
    ...(deps.launchEnv ?? (() => laneLaunchEnv(process.env, configPath())))(),
    DORI_STATE_DIR: resolve(config.stateDir),
  };
  const spec = { name: key, role: "lane", container: "tab", cwd, env, model } as const;
  const ref = await createFree(deps, runtime, config.laneWorkspace ? { ...spec, group: config.laneWorkspace } : spec);
  try {
    // hc may have given the new terminal the very id the lane had before the restart: then there is no old one.
    if (formatRef(ref) !== formatRef(found.ref)) await clearOld(deps, found);
    await untilFree(deps, found);
    const { tab: _tab, ...latest } = await current(deps, found);
    const note = `reopened in ${formatRef(ref)}`;
    await registry.write({
      ...latest,
      ...sessionFields(ref),
      session: found.session,
      history: [...(latest.history ?? []), { at: iso(clock), status: statusOf(latest), note }],
    });
    // With the prompt goes a `--` before it: --session after that would be read as text.
    const command = config.agentCommand.filter(
      (part, i, all) => !part.includes("{prompt}") && !(part === "--" && all[i + 1]?.includes("{prompt}")),
    );
    const argv = [...fill(command, { model }), "--session", found.session];
    await runtime.start(ref, argv.map(quoteForPane).join(" "));
  } catch (e) {
    await runtime.close(ref, "container");
    throw e;
  }
  return ref;
};
