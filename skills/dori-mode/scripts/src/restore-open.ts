import { resolve } from "node:path";

import { formatRef, parseRef, type SessionRef, type SessionRuntime } from "../../../../src/runtime/types.ts";
import { configPath, fill } from "./config.ts";
import { hcLabels } from "./hc-labels.ts";
import { quoteForPane } from "./launch-footer.ts";
import { type Lane, type Registry, sessionFields, statusOf } from "./registry.ts";
import type { RestoreDeps } from "./restore.ts";
import { clearOld, dropEmpty } from "./restore-clear.ts";
import { type Found, type Placed, processes, runningAs } from "./restore-plan.ts";
import type { Journal } from "./restore-state.ts";
import { type ChosenRuntimes, iso } from "./run.ts";
import { laneLaunchEnv } from "./slack-token.ts";

export type Opening = {
  readonly deps: RestoreDeps;
  readonly rts: ChosenRuntimes;
  readonly journal: Journal;
  readonly boot: string;
  /** Where a lane is reopened. */
  readonly homeOf: (old?: SessionRef) => SessionRuntime;
};

/**
 * hc gives old ids out again after a restart. A lane that is done keeps no claim on the terminal that now has its id: its
 * close would end the lane living there, and a claim made from there would be taken for its own.
 */
const takeId = async ({ registry, clock }: RestoreDeps, key: string, ref: SessionRef): Promise<void> => {
  for (const lane of (await registry.scan()).lanes) {
    const status = statusOf(lane);
    if (lane.key === key || (status !== "done-claimed" && status !== "verified-done")) continue;
    if (!lane.sessionRef || formatRef(lane.sessionRef) !== formatRef(ref)) continue;
    const { sessionRef: _ref, pane: _pane, tab: _tab, ...kept } = lane;
    const note = `its terminal ${formatRef(ref)} is gone; lane ${key} has that id now`;
    await registry.write({ ...kept, history: [...(lane.history ?? []), { at: iso(clock), status, note }] });
  }
};

const at = (ref: SessionRef | undefined): string | undefined => ref && formatRef(ref);

/** The lane as it is now: a batch can come minutes after the plan, and a close or a pause in between holds. */
export const current = async (registry: Registry, { lane, ref }: Found): Promise<Lane> => {
  const now = await registry.read(lane.key);
  if (!now || statusOf(now) === "closed") throw new Error("was closed meanwhile");
  if (at(now.sessionRef) !== at(ref)) throw new Error("moved to another terminal meanwhile");
  return now;
};

/**
 * The agent's command without its prompt. A lane whose model was never written down (an adopted one) gets no model
 * flag either: the agent then goes on with the model its session had, where the default could be another.
 */
const commandFor = (agentCommand: readonly string[], model: string | undefined): string[] => {
  const parts = agentCommand.filter((part) => !part.includes("{prompt}"));
  if (model !== undefined) return fill(parts, { model });
  return parts.filter((part, i) => !part.includes("{model}") && !(part.startsWith("-") && parts[i + 1] === "{model}"));
};

/** Opens the lane's session in a new terminal, with the old one out of the way and the registry written before the agent starts. */
export const openLane = async ({ deps, rts, journal, boot, homeOf }: Opening, found: Found): Promise<Placed> => {
  const { config, clock, registry } = deps;
  const { session } = found;
  const lane = await current(registry, found);
  const runtime = homeOf(found.ref);
  const model = lane.model ?? config.defaultModel;
  const env = {
    ...(deps.launchEnv ?? (() => laneLaunchEnv(process.env, configPath())))(),
    DORI_STATE_DIR: resolve(config.stateDir),
  };
  // A run cut off between making a terminal and writing it down left it to nobody but the journal.
  const left = parseRef(journal.last(lane.key) ?? "");
  const mine = left && (left.runtime !== "hc" || (await hcLabels(deps.run, left))["dori.lane"] === lane.key);
  if (left && mine && formatRef(left) !== at(found.ref)) await dropEmpty(rts, left);
  const spec = {
    name: lane.key,
    role: "lane",
    container: "tab",
    cwd: lane.cwd ?? config.defaultCwd,
    env,
    model,
  } as const;
  const ref = await runtime.create(config.laneWorkspace ? { ...spec, group: config.laneWorkspace } : spec);
  const mark = `restore ${boot.slice(0, 8)}-${clock.now().toString(36)}`;
  journal.set(lane.key, { opened: formatRef(ref), mark });
  // Making the terminal and closing the old one take a while; what was done to the lane meanwhile counts.
  let latest: Lane;
  try {
    // hc may have given the new terminal the very id the lane had before the restart: then there is no old one.
    if (found.ref && at(ref) !== at(found.ref)) await clearOld(deps, rts, { ...found, ref: found.ref });
    // Minutes may lie between the plan and this batch, and a person may have opened the session by hand.
    const other = runningAs(await processes(deps.run), lane, session);
    if (other) throw new Error(`ELSEWHERE by now, as pid ${other.pid}; left alone`);
    latest = await current(registry, found);
  } catch (e) {
    await runtime.close(ref, "container");
    throw e;
  }
  // Written down before the agent starts: a run cut off here finds the lane in its new session, not a second one.
  const { tab: _tab, ...kept } = latest;
  const moved: Lane = {
    ...kept,
    ...sessionFields(ref),
    session,
    history: [
      ...(latest.history ?? []),
      { at: iso(clock), status: statusOf(latest), note: `reopened in ${formatRef(ref)}` },
    ],
  };
  await registry.write(moved);
  await takeId(deps, lane.key, ref);
  const argv = [...commandFor(config.agentCommand, lane.model), "--session", session];
  try {
    await runtime.start(ref, argv.map(quoteForPane).join(" "));
  } catch (e) {
    await runtime.close(ref, "container");
    throw e;
  }
  return { lane: moved, ref, session };
};
