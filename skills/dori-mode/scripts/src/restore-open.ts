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

const POLL_MS = 2_000;
const EXIT_TRIES = 15;

/**
 * Waits until no process holds the lane's session. An omo whose pane was just closed takes a moment to end, and can be
 * more than one process; what is still there after half a minute is a session someone else has open.
 */
const untilFree = async ({ run, clock }: RestoreDeps, lane: Lane, session: string): Promise<void> => {
  for (let i = 0; ; i++) {
    const other = runningAs(await processes(run), lane, session);
    if (!other) return;
    if (i >= EXIT_TRIES) throw new Error(`ELSEWHERE by now, as pid ${other.pid}; left alone`);
    await clock.sleep(POLL_MS);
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
  // With the prompt goes a `--` before it: --session after that would be read as text.
  const parts = agentCommand.filter(
    (part, i) => !part.includes("{prompt}") && !(part === "--" && agentCommand[i + 1]?.includes("{prompt}")),
  );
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
  const mine = left && (left.runtime !== "hc" || (await hcLabels(deps.run, left))?.["dori.lane"] === lane.key);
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
    await untilFree(deps, lane, session);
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
    // Its terminal has its own label from here on, whatever the adopted one was opened as.
    ...(latest.model === undefined ? { adoptedLabel: lane.key } : {}),
    history: [
      ...(latest.history ?? []),
      { at: iso(clock), status: statusOf(latest), note: `reopened in ${formatRef(ref)}` },
    ],
  };
  await registry.write(moved);
  const argv = [...commandFor(config.agentCommand, lane.model), "--session", session];
  try {
    await runtime.start(ref, argv.map(quoteForPane).join(" "));
  } catch (e) {
    await runtime.close(ref, "container");
    throw e;
  }
  return { lane: moved, ref, session };
};
