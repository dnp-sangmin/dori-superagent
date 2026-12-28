import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { closeLane, watchTick } from "../src/done-flow.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, hcSent, newWorld, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const limits = { memoryMaxGb: 0.25, cpuWeight: 80 };
for (const bad of [{ ...limits, memoryMaxGb: 0 }, { ...limits, cpuWeight: 10001 }, { memoryMaxGb: 1 }]) {
  test(`refuse invalid lane limits ${JSON.stringify(bad)}`, async () => {
    const file = join(state.dir, "config.json");
    await Bun.write(file, JSON.stringify({ laneScope: bad }));
    await expect(loadConfig(file)).rejects.toThrow("laneScope");
  });
}

const setup = async () => {
  const world = newWorld();
  const base = depsFor(world, fakeClock(0), state.dir, {
    runtime: "hc",
    agentCommand: ["agent", "two words"],
    startupWaitSeconds: 0,
    laneScope: limits,
  });
  const brief = join(state.dir, "brief");
  await Bun.write(brief, "# work");
  const input = { key: "one-two", brief, title: "test", done: "closed acme/app#2" };
  return { world, base, input };
};

test("launch warns and keeps the original command without a user manager", async () => {
  const { world, base, input } = await setup();
  const result = await launchLane(base, input);
  expect(result.warnings).toHaveLength(1);
  expect(hcSent(world)).toEqual(["agent 'two words'"]);
  expect(result.lane.slice).toBeUndefined();
});

test.if(process.platform === "linux")("a rejected slice limit never starts an unlimited agent", async () => {
  const { world, base, input } = await setup();
  const run: Runner = async (argv) => {
    if (argv[0] === "systemd-run" || argv.includes("start")) return { code: 0, out: "", err: "" };
    return base.run(argv);
  };
  await expect(launchLane({ ...base, run }, input)).rejects.toThrow("set-property");
  expect(hcSent(world)).toEqual([]);
});

test.if(process.platform === "linux")("watch records a kill once, not pressure, before any done claim", async () => {
  const { base: deps, input, world } = await setup();
  const events = join(state.dir, "memory.events");
  const slice = { unit: "dori-lanes-abc.slice", events };
  await deps.registry.write({ ...input, openedAt: new Date(0).toISOString(), thread: "none", slice });
  await Bun.write(events, "oom 2\noom_kill 0\n");
  expect(await watchTick(deps)).toEqual([]);
  await Bun.write(events, "oom 3\noom_kill 1\n");
  expect(await watchTick(deps)).toEqual(["LANE_OOM one-two the kernel ended a process at the lane's memory limit"]);
  expect((await deps.registry.read(input.key))?.reason).toBe("memory limit");
  // The agent may well live on: nothing of the lane is stopped.
  expect(world.calls.filter(([cmd]) => cmd === "systemctl")).toEqual([]);
  expect(await watchTick(deps)).toEqual([]);
});

test.if(process.platform === "linux")("close stops the recorded slice after the terminal without ps", async () => {
  const { base, world, input } = await setup();
  const { lane } = await launchLane(base, input);
  const slice = { unit: "dori-lanes-abc.slice", events: join(state.dir, "memory.events") };
  let stopped = "";
  const run: Runner = async (argv) => {
    if (argv[0] === "systemctl" && argv.includes("stop") && !world.terminals["t1"]) {
      stopped = argv.at(-1) ?? "";
      return { code: 0, out: "", err: "" };
    }
    return base.run(argv);
  };
  await closeLane({ ...base, run }, { ...lane, slice }, "done");
  expect(stopped).toBe(slice.unit);
  expect(world.calls.some(([cmd]) => cmd === "ps")).toBe(false);
});

test.if(process.platform === "linux")("a lane closes when its terminal and its slice are already gone", async () => {
  const { base, world, input } = await setup();
  const { lane } = await launchLane(base, input);
  delete world.terminals["t1"];
  const slice = { unit: "dori-lanes-abc.slice", events: join(state.dir, "memory.events") };
  const run: Runner = async (argv) =>
    argv[0] === "systemctl" ? { code: 5, out: "", err: "Unit not loaded." } : base.run(argv);
  await closeLane({ ...base, run }, { ...lane, slice }, "done");
  const closed = await base.registry.read(input.key);
  expect(closed?.status).toBe("closed");
  expect(closed?.receipt).toMatchObject({
    cleanup: expect.arrayContaining([`${slice.unit} not stopped: Unit not loaded.`]),
  });
});
