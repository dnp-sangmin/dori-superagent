import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";

import { Reports } from "../src/reports.ts";
import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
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

test("a lane whose question or done claim was answered is woken like any other", async () => {
  await w.register(
    lane(1),
    lane(2, { status: "not-done", objection: { at: "2026-01-01T11:50:00.000Z", reasons: ["no"] } as never }),
    lane(3),
  );
  const reports = new Reports(w.state.dir);
  const asked = Date.parse("2026-01-01T11:40:00.000Z");
  for (const [key, kind] of [
    ["lane-1", "question"],
    ["lane-2", "done"],
    ["lane-3", "question"],
  ] as const)
    reports.report(key, kind, "said", asked);
  w.sessionFile(1, "[linux-lead] take A", "2026-01-01T11:45:00.000Z");
  w.sessionFile(3, "[LEAD] your work thread has had no update for 40 min.", "2026-01-01T11:55:00.000Z");
  expect(plain((await restoreLanes(w.deps())).lines)).toEqual([
    "REOPENED lane-3 blocked, so not woken",
    "WOKEN lane-1",
    "WOKEN lane-2",
  ]);
});

test("a lane closed while its agent starts leaves no agent behind", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "send") await d.registry.write(lane(1, { status: "closed" }));
    return answer;
  };
  expect((await restoreLanes({ ...d, run })).lines).toEqual(["FAILED lane-1 was closed meanwhile"]);
  expect(w.world.terminals["t1"]).toBeUndefined();
});

test("a report cut off by the crash does not keep its lane asleep", async () => {
  await w.register(lane(1));
  new Reports(w.state.dir).report("lane-1", "milestone", "half way", 0);
  appendFileSync(new Reports(w.state.dir).path("lane-1"), '{"type":"report","key":"lane-1","ki');
  expect((await restoreLanes(w.deps())).lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a refused done claim whose reasons never arrived is told with the wake text, and only then", async () => {
  const objection = { at: "2026-01-01T11:58:00.000Z", reasons: ["`bun test` is $(red)", "no PR"] };
  await w.register(...[1, 2].map((n) => lane(n, { status: "not-done", objection })));
  w.sessionFile(2, "[LEAD] not done: no PR; keep working, claim again when fixed", "2026-01-01T11:58:01.000Z");
  await restoreLanes(w.deps());
  const refused = w.wakes().filter((text) => text.includes("refused"));
  expect(w.wakes()).toHaveLength(2);
  expect(refused).toHaveLength(1);
  expect(refused[0]).toEndWith("not done: 'bun test' is (red); no PR; keep working, claim again when fixed.");
});

test("a lane on hc is told the lead's terminal of today, or to send nothing when that is not the lead's", async () => {
  const wake = async (leadPane: string, n: number) => {
    await w.register(lane(n));
    const d = w.deps();
    await restoreLanes({ ...d, config: { ...d.config, leadPane } });
    return w.wakes().at(-1);
  };
  expect(await wake("t1", 1)).toContain("report with dori report only"); // lane-1 itself has that id now
  expect(await wake("t99", 2)).toContain("report with dori report only"); // gone
  w.world.terminals["t90"] = hcTerm({ labels: { "dori.role": "lead" } });
  expect(await wake("t90", 3)).toContain("The lead's terminal is t90 now");
  w.world.terminals["t91"] = hcTerm(); // started by hand, so without a label
  expect(await wake("t91", 4)).toContain("The lead's terminal is t91 now");
});

test("trouble that went away and came back is told to the lead again", async () => {
  w.world.terminals["t90"] = hcTerm({ labels: { "dori.role": "lead" } });
  const { session: _session, ...lost } = lane(1);
  const d = w.deps();
  const deps = { ...d, config: { ...d.config, leadPane: "t90" } };
  const told = () => hcSent(w.world).filter((text) => text.startsWith("[DORI]")).length;
  const after: number[] = [];
  for (const status of ["working", "working", "closed", "working"] as const) {
    await w.register({ ...lost, status });
    await restoreLanes(deps);
    after.push(told());
  }
  expect(after).toEqual([1, 1, 1, 2]);
});

test("lanes without the lead's id are named to the lead with the id it has when it hears of them", async () => {
  await w.register(lane(1), lane(2), lane(3, { status: "paused" }));
  new Reports(w.state.dir).report("lane-1", "question", "A or B?", 0);
  const d = w.deps();
  const withLead = (leadPane: string) => ({ ...d, config: { ...d.config, leadPane } });
  const first = await restoreLanes(withLead("t1")); // before the lead is up: a lane has its old id
  expect(first.lines.at(-1)).toStartWith("LEAD_NOT_TOLD hc:t1 is lane ");
  expect(w.wakes()[0]).toContain("send nothing to it");
  w.world.terminals["t90"] = hcTerm({ labels: { "dori.role": "lead" } });
  await restoreLanes(withLead("t90"));
  await restoreLanes(withLead("t90"));
  const news = hcSent(w.world).filter((text) => text.startsWith("[DORI]"));
  expect(news).toHaveLength(1);
  expect(news[0]).toEndWith("tell them it is t90 now: lane-1, lane-2, lane-3.");
});

test("a lead is not taken for a lane whose record still has that id from before the restart", async () => {
  w.world.terminals["t75"] = hcTerm({ labels: { "dori.role": "lead" } });
  await w.register(...[1, 2, 3, 4, 5].map((n) => lane(n)));
  const d = w.deps();
  const r = await restoreLanes({ ...d, config: { ...d.config, leadPane: "t75" } });
  expect(r.exitCode).toBe(0);
  expect(w.wakes()).toHaveLength(5);
  expect(w.wakes().every((text) => text.includes("The lead's terminal is t75 now"))).toBe(true);
});
