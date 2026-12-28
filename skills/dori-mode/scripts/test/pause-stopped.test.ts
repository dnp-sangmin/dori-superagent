import { afterEach, beforeEach, expect, test } from "bun:test";
import { freshnessTick } from "../src/freshness.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { Reports } from "../src/reports.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { FAILED, MIN, PROVIDER_FAILED, T0, box, lane } from "./stopped-lane.ts";

let state: ReturnType<typeof withState>;
let reports: Reports;

beforeEach(() => {
  state = withState();
  reports = new Reports(state.dir);
});

afterEach(() => state.done());

const adopted: Lane = { ...lane, reportProtocol: undefined };
test.each<[string, Lane, "milestone" | "blocker"]>([
  ["a working lane", lane, "milestone"],
  ["a lane the lead called not done", { ...lane, status: "not-done" }, "milestone"],
  ["an adopted lane", adopted, "milestone"],
  ["a lane whose last report is a blocker", lane, "blocker"],
])("%s that was stopped and paused is told to go on by the resume itself, once", async (_name, held, kind) => {
  reports.report(lane.key, kind, "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen: PROVIDER_FAILED + box("", FAILED) }) };
  const clock = fakeClock(T0);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  await deps.registry.write(held);
  const { lane: paused, lines } = await pauseLane(deps, held, "wait");
  expect(lines[0]).toContain("its model provider had stopped it");
  world.calls.splice(0);
  const told = () => world.calls.filter((c) => c.includes("send") && c.at(-1)?.includes("Go on")).length;
  expect((await resumeLane(deps, paused, "go on")).code).toBe(0);
  expect(told()).toBe(1);
  clock.at += 10 * MIN;
  await freshnessTick(deps, "/home/test");
  expect(told()).toBe(1);
});

test("a stopped lane that refuses the text stays paused", async () => {
  const world = newWorld();
  world.terminals = { t7: hcTerm({ status: { state: "error" }, screen: PROVIDER_FAILED + box("", FAILED) }) };
  const deps = depsFor(world, fakeClock(T0), state.dir, {});
  const paused: Lane = { ...lane, status: "paused", pausedFrom: "working" };
  await deps.registry.write(paused);
  const run: Runner = async (argv, opts) =>
    argv.at(-1)?.includes("Go on") ? { code: 9, out: "", err: "blocked" } : deps.run(argv, opts);
  const r = await resumeLane({ ...deps, run }, paused, "go on");
  expect([r.code, r.lines[0]]).toEqual([3, expect.stringContaining("RESUME_UNVERIFIED")]);
  expect((await deps.registry.read(lane.key))?.status).toBe("paused");
});

/** Without the Working line an old report and an empty input read as stalled, and a stalled lane is not nudged. */
const AT_WORK = ` Working (3m 2s)\n${box("", "running")}`;

test.each([
  ["a lane to be nudged", "working", AT_WORK],
  ["a lane to be woken", "error", PROVIDER_FAILED + box("", FAILED)],
])(
  "%s that is paused while its pane is read stays paused: nothing is typed or posted",
  async (_name, status, screen) => {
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
    world.terminals = { t7: hcTerm({ status: { state: status }, screen }) };
    clock.at = T0 + 25 * MIN;
    await freshnessTick({ ...deps, run }, "/home/test");
    expect((await deps.registry.read(lane.key))?.status).toBe("paused");
    expect(world.calls.filter((c) => c.includes("send") || c[0] === "notify")).toEqual([]);
  },
);

test("a lane that is paused while the nudge is typed is not posted for", async () => {
  reports.report(lane.key, "milestone", "started", T0);
  const world = newWorld();
  world.terminals = { t7: hcTerm({ screen: AT_WORK }) };
  const clock = fakeClock(T0 + 25 * MIN);
  const hooks = { threadReply: ["notify", "{thread}", "{text}"] };
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20, postAfterMin: 20, hooks });
  await deps.registry.write(lane);
  const run: Runner = async (argv, opts) => {
    const sent = await deps.run(argv, opts);
    if (argv.includes("send")) await deps.registry.write({ ...lane, status: "paused" });
    return sent;
  };
  await freshnessTick({ ...deps, run }, "/home/test");
  expect(world.calls.filter((c) => c.includes("send"))).toHaveLength(1);
  expect(world.calls.filter((c) => c[0] === "notify")).toEqual([]);
  expect((await deps.registry.read(lane.key))?.status).toBe("paused");
});
