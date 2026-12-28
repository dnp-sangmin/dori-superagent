import { afterEach, beforeEach, expect, test } from "bun:test";

import { Reports } from "../src/reports.ts";
import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { hcSent } from "./fakes.ts";
import { lane, plain, restoreWorld, type RestoreWorld } from "./restore-world.ts";

// What a reopened lane, and the lead, are told; and what is left unsaid.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("a lane that reported a blocker, a question or a halt gets its session back and no word to go on", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n)));
  const reports = new Reports(w.state.dir);
  reports.report("lane-1", "blocker", "token ceiling reached", 0);
  reports.report("lane-2", "question", "A or B?", 0);
  reports.report("lane-3", "halted", "stopped", 0);
  reports.report("lane-4", "milestone", "half way", 0);
  w.goalFile(1, "blocked");

  const r = await restoreLanes(w.deps());

  expect(r.exitCode).toBe(0);
  expect(plain(r.lines)).toEqual([
    "REOPENED lane-1 blocked, so not woken",
    "REOPENED lane-2 blocked, so not woken",
    "REOPENED lane-3 halted, so not woken",
    "WOKEN lane-4",
  ]);
  expect(hcSent(w.world).filter((text) => text.startsWith("/goal"))).toEqual([]);
});

test("a goal that was paused is resumed before the wake text; one that does not resume is tried again", async () => {
  await w.register(lane(1));
  w.goalFile(1, "paused");

  const first = await restoreLanes(w.deps());
  expect(first.exitCode).toBe(1);
  expect(first.lines[0]).toStartWith("GOAL lane-1 is paused and did not resume");
  expect(w.wakes()).toEqual([]);

  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const terminal = w.world.terminals["t1"];
    if (argv.at(-1) === "/goal resume" && terminal)
      Object.assign(terminal, { screen: "Goal active", status: { state: "idle", app: "omo" } });
    return answer;
  };
  expect((await restoreLanes({ ...d, run })).lines).toEqual(["WOKEN lane-1 hc:t1"]);
  expect(w.wakes()).toHaveLength(1);
});

test("a lane that got the lead's old id is not told what the lead should hear", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const r = await restoreLanes({ ...d, config: { ...d.config, leadPane: "t1" } });
  expect(r.lines).toEqual(["WOKEN lane-1 hc:t1", "LEAD_NOT_TOLD hc:t1 is lane lane-1 now"]);
  expect(hcSent(w.world).filter((text) => text.startsWith("[DORI]"))).toEqual([]);
});

test("a lane closed while its terminal is being made stays closed, and that terminal goes", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") await d.registry.write(lane(1, { status: "closed" }));
    return answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines).toEqual(["FAILED lane-1 was closed meanwhile"]);
  expect((await d.registry.read("lane-1"))?.status).toBe("closed");
  expect(w.starts()).toEqual([]);
  expect(w.world.terminals["t1"]).toBeUndefined();
});

test("a process list that cannot be read opens nothing", async () => {
  await w.register(lane(1));
  w.hands.table = "";
  expect(await restoreLanes(w.deps())).toEqual({ exitCode: 1, lines: ["RESTORE ps lists no process"] });
});
