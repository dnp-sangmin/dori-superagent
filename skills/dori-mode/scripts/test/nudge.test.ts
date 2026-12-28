import { afterEach, beforeEach, expect, test } from "bun:test";
import { freshnessTick } from "../src/freshness.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { Reports } from "../src/reports.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const MIN = 60_000;

const lane: Lane = {
  key: "report-lane",
  title: "reports",
  thread: "chat:team/1",
  sessionRef: { runtime: "hc", id: "t7" },
  brief: "/b.md",
  done: "file /done.md",
  openedAt: new Date(T0).toISOString(),
  reportProtocol: "jsonl-v1",
  status: "working",
};

let state: ReturnType<typeof withState>;
let reports: Reports;

beforeEach(() => {
  state = withState();
  reports = new Reports(state.dir);
});

afterEach(() => state.done());

const PROVIDER_FAILED =
  " The model provider could not complete the request after 5 retries (network error).\n Cache hit 0.0%, 0.0s\n";
const CAPPED = " Warning: Goal continuation blocked: continuation cap reached. Send any message to resume.\n";
/** omo's input box with what is typed in it, and the last line of the footer under it. */
const box = (typed: string, footer: string): string =>
  `${"─".repeat(20)}\n❯ ${typed}\n${"─".repeat(20)}\n/tmp/w • 5.4K/200K\n${footer}\n`;
const FAILED = "failed · provider_error";
const CAP = "Goal blocked: continuation cap reached waiting_human · goal_blocked";

/** One sweep every 5 minutes for 85, idle first: a person who types comes to a lane that has already stopped. */
const wakes = async (screen: string, status: string): Promise<string[][]> => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ status: { state: status }, screen: "❯ " }) };
  const clock = fakeClock(T0);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  await deps.registry.write(lane);
  for (let min = 5; min <= 85; min += 5) {
    if (min > 25) world.terminals["t7"] = hcTerm({ status: { state: status }, screen });
    clock.at = T0 + min * MIN;
    await freshnessTick(deps, "/home/test");
  }
  return world.calls.filter((c) => c.includes("send") && c.at(-1)?.includes("Go on where you stopped"));
};

test.each([
  ["a turn the provider failed", "error", PROVIDER_FAILED + box("", FAILED)],
  ["a goal that gave up on the provider", "blocked", PROVIDER_FAILED + CAPPED + box("", CAP)],
])("%s is told to go on once per nudgeAfterMin, by force", async (_name, status, screen) => {
  const sends = await wakes(screen, status);
  expect(sends).toHaveLength(3);
  expect(sends.every((argv) => argv.includes("--force"))).toBe(true);
});

test.each([
  ["a goal that gave up on something else", " Done.\n" + CAPPED + box("", CAP)],
  [
    "a goal the lane blocked itself",
    PROVIDER_FAILED + box("", "Goal blocked: needs a decision waiting_human · goal_blocked"),
  ],
  ["a person typing in the stopped lane", PROVIDER_FAILED + box("switch to the other mod", FAILED)],
  ["a draft that starts with an empty line", PROVIDER_FAILED + box("\n  switch to the other mod", FAILED)],
  ["a failed compaction", "Error: compaction failed\n" + box("", FAILED)],
  ["a plain idle prompt", box("", "idle")],
])("%s is left to a person", async (_name, screen) => {
  expect(await wakes(screen, "error")).toEqual([]);
});

test("a silent lane with unsent text in its input is named once and not typed into", async () => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ screen: box("half a sentence", "done") }) };
  const clock = fakeClock(T0);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  await deps.registry.write(lane);
  const kinds: string[] = [];
  for (const min of [25, 30, 35]) {
    clock.at = T0 + min * MIN;
    kinds.push(...(await freshnessTick(deps, "/home/test")).map((act) => act.kind));
  }
  expect(kinds).toEqual(["warning"]);
  expect(world.calls.filter((c) => c.includes("send"))).toEqual([]);
});

test("a wake that was not typed is tried again on the next sweep, and a paused lane gets none", async () => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  const clock = fakeClock(T0 + 25 * MIN);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  const sweep = async (term: Parameters<typeof hcTerm>[0]): Promise<string[]> => {
    world.terminals = { t7: hcTerm(term) };
    clock.at += 5 * MIN;
    await freshnessTick(deps, "/home/test");
    return world.calls
      .splice(0)
      .filter((c) => c.includes("send"))
      .map((c) => c.at(-1) ?? "");
  };
  const stopped = PROVIDER_FAILED + box("", FAILED);
  await deps.registry.write(lane);
  await sweep({ screen: "❯ " });
  // A shell in front: nothing may be typed.
  expect(await sweep({ screen: stopped, foreground: { name: "zsh", argv: ["zsh"], pid: 950 } })).toEqual([]);
  await deps.registry.write({ ...lane, status: "paused" });
  expect(await sweep({ screen: stopped, status: { state: "error" } })).toEqual([]);
  await deps.registry.write(lane);
  expect(await sweep({ screen: stopped, status: { state: "error" } })).toEqual([expect.stringContaining("Go on")]);
});

test("an adopted lane whose pane is gone does not end the sweep of the lanes after it", async () => {
  const world = newWorld();
  world.terminals = { t8: hcTerm({ screen: box("", "done") }) };
  const deps = depsFor(world, fakeClock(T0 + 25 * MIN), state.dir, { nudgeAfterMin: 20 });
  const { reportProtocol: _, ...adopted } = lane;
  await deps.registry.write({ ...adopted, key: "a-gone", lastReplyAt: T0 });
  await deps.registry.write({ ...adopted, key: "b-here", lastReplyAt: T0, sessionRef: { runtime: "hc", id: "t8" } });
  const acts = await freshnessTick(deps, "/home/test");
  expect(acts.filter((a) => a.kind === "nudged").map((a) => a.lane)).toEqual(["b-here"]);
});

test.each([
  ["a failed turn", "error", box("", FAILED)],
  ["a goal at its cap", "blocked", CAPPED + box("", CAP)],
])(
  "%s: a pause holds although the goal command shows no answer, and nothing wakes the lane",
  async (_name, state_, tail) => {
    reports.report(lane.key, "milestone", "started", T0);
    const world = newWorld();
    world.terminals = { t7: hcTerm({ status: { state: state_ }, screen: PROVIDER_FAILED + tail }) };
    const clock = fakeClock(T0);
    const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
    await deps.registry.write(lane);
    expect((await pauseLane(deps, lane, "wait")).code).toBe(0);
    expect(
      world.calls
        .splice(0)
        .filter((c) => c.includes("send"))
        .map((c) => c.at(-1)),
    ).toEqual(["/goal pause"]);
    for (const min of [25, 50, 75]) {
      clock.at = T0 + min * MIN;
      await freshnessTick(deps, "/home/test");
    }
    expect(world.calls.filter((c) => c.includes("send"))).toEqual([]);
  },
);

test.each([
  ["nothing could be typed", { foreground: { name: "zsh", argv: ["zsh"], pid: 950 } }, undefined],
  ["the lane went to work again", {}, "working"],
])("a stopped lane is not called paused when %s", async (_name, over, onEnterStatus) => {
  const world = newWorld();
  const screen = PROVIDER_FAILED + box("", FAILED);
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen, ...over }) };
  if (onEnterStatus) world.onEnterStatus = onEnterStatus;
  const deps = depsFor(world, fakeClock(T0), state.dir, { nudgeAfterMin: 20 });
  await deps.registry.write(lane);
  const paused = await pauseLane(deps, lane, "wait");
  expect(paused.code).toBe(3);
  expect((await deps.registry.read(lane.key))?.status).toBe("working");
});

test("a paused stopped lane is resumed on the owner's word, and the next sweep wakes it", async () => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen: PROVIDER_FAILED + box("", FAILED) }) };
  const clock = fakeClock(T0);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  await deps.registry.write(lane);
  const { lane: held } = await pauseLane(deps, lane, "wait");
  expect((await resumeLane(deps, held, "go on")).code).toBe(0);
  world.calls.splice(0);
  for (const min of [25, 30]) {
    clock.at = T0 + min * MIN;
    await freshnessTick(deps, "/home/test");
  }
  expect(world.calls.filter((c) => c.includes("send")).map((c) => c.at(-1))).toEqual([
    expect.stringContaining("Go on"),
  ]);
});

test.each([
  ["a lane to be nudged", box("", "done")],
  ["a lane to be woken", PROVIDER_FAILED + box("", FAILED)],
])("%s that is paused while its pane is read stays paused: nothing is typed or posted", async (_name, screen) => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen: "❯ " }) };
  const clock = fakeClock(T0);
  const hooks = { threadReply: ["notify", "{thread}", "{text}"] };
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20, postAfterMin: 20, hooks });
  await deps.registry.write({ ...lane, lastWakeAt: T0 - 60 * MIN });
  let reads = 0;
  const run: Runner = async (argv, opts) => {
    // The sweep reads the pane once at its start and once more right before it types.
    if (argv.includes("read") && ++reads % 2 === 0) await deps.registry.write({ ...lane, status: "paused" });
    return deps.run(argv, opts);
  };
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen }) };
  clock.at = T0 + 25 * MIN;
  await freshnessTick({ ...deps, run }, "/home/test");
  expect((await deps.registry.read(lane.key))?.status).toBe("paused");
  expect(world.calls.filter((c) => c.includes("send") || c[0] === "notify")).toEqual([]);
});
