import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { closeLane } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { pauseAsked, pauseLane, resumeLane } from "../src/pause.ts";
import type { Lane } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const lane: Lane = {
  key: "report-lane",
  title: "reports",
  thread: "none",
  sessionRef: { runtime: "hc", id: "t7" },
  brief: "/b.md",
  done: "file /done.md",
  openedAt: new Date(T0).toISOString(),
  reportProtocol: "jsonl-v1",
  status: "working",
  cwd: "/repo",
};
const FAILED =
  " The model provider could not complete the request after 5 retries (network error).\n Cache hit 0.0%, 0.0s\n";
const CAPPED = " Warning: Goal continuation blocked: continuation cap reached. Send any message to resume.\n";
/** omo's input box with what is typed in it, and the last line of the footer under it. */
const box = (typed: string, footer: string): string =>
  `${"─".repeat(20)}\n❯ ${typed}\n${"─".repeat(20)}\n/tmp/w • 5.4K/200K\n${footer}\n`;
const STOPPED = FAILED + box("", "failed · provider_error");
const CAP = "Goal blocked: continuation cap reached waiting_human · goal_blocked";

let state: ReturnType<typeof withState>;
let w: ReturnType<typeof setup>;
const setup = () => {
  const world = newWorld();
  const clock = fakeClock(T0);
  const deps = depsFor(world, clock, state.dir, { nudgeAfterMin: 20 });
  const show = (screen: string, status = "error") => {
    world.terminals = { t7: hcTerm({ status: { state: status }, screen }) };
  };
  const wakes = () => world.calls.filter((c) => c.includes("send") && c.at(-1)?.includes("Go on where you stopped"));
  /** A sweep every five minutes, as the monitor runs it; the lines about stalls. */
  const sweep = async (minutes: number, run: Runner = deps.run): Promise<string[]> => {
    const lines: string[] = [];
    for (let m = 5; m <= minutes; m += 5) {
      clock.at += 5 * 60_000;
      const acts = await freshnessTick({ ...deps, run }, "/home/test");
      lines.push(...acts.filter((a) => a.kind === "stalled").map((a) => a.detail));
    }
    return lines;
  };
  return { world, clock, deps, show, wakes, sweep };
};
beforeEach(async () => {
  state = withState();
  w = setup();
  new Reports(state.dir).report(lane.key, "milestone", "started", T0);
  await w.deps.registry.write(lane);
});
afterEach(() => state.done());

test.each([
  ["a failed turn", STOPPED, "error"],
  ["a failed turn under old output that starts with running", ` running 5 tests\n${STOPPED}`, "error"],
  ["a goal that gave up on the provider", FAILED + CAPPED + box("", CAP), "blocked"],
])(
  "%s: told to go on every 20 minutes, by force, six times; then a person is told once",
  async (_name, screen, status) => {
    w.show(screen, status);
    const lines = await w.sweep(300);
    expect(w.wakes()).toHaveLength(6);
    expect(w.wakes().every((argv) => argv.includes("--force"))).toBe(true);
    expect(lines).toEqual([
      "idle prompt without Working or a fresh report",
      "still stopped after 6 messages to go on; no more are sent",
    ]);
  },
);

test.each([
  ["a goal that gave up on something else", ` Done.\n${CAPPED}${box("", CAP)}`],
  ["a goal the lane blocked itself", FAILED + box("", "Goal blocked: needs a decision waiting_human · goal_blocked")],
  ["text someone typed and did not send", FAILED + box("switch to the other mod", "failed · provider_error")],
  ["such text after an empty line", FAILED + box("\n  switch to the other mod", "failed · provider_error")],
  ["a failed compaction", `Error: compaction failed\n${box("", "failed · provider_error")}`],
  ["a plain idle prompt", box("", "idle")],
])("%s: left to a person", async (_name, screen) => {
  w.show(box("", "idle"));
  await w.sweep(25);
  w.show(screen);
  await w.sweep(60);
  expect(w.wakes()).toEqual([]);
});

test("a goal that is still active goes on by itself; once it gave up, the lane is told", async () => {
  w.show(STOPPED);
  const id = "00000001-0000-4000-8000-000000000000";
  const dir = sessionDirFor(w.deps.config.sessionsDir, "/repo");
  mkdirSync(join(dir, "extensions", "goal"), { recursive: true });
  const first = { type: "message", message: { role: "user", content: `You are the ${lane.key} lane` } };
  writeFileSync(join(dir, `2026-01-01T12-00-01-000Z_${id}.jsonl`), `${JSON.stringify(first)}\n`);
  const goal = (status: string) =>
    writeFileSync(join(dir, "extensions", "goal", `${id}.json`), JSON.stringify({ version: 1, goal: { status } }));
  goal("active");
  await w.sweep(60);
  expect(w.wakes()).toEqual([]);
  goal("blocked");
  await w.sweep(5);
  expect(w.wakes()).toHaveLength(1);
});

test("a lane someone asked to wait is named and not woken, though the pause was not confirmed", async () => {
  w.show(STOPPED);
  const asked = await pauseLane(w.deps, lane, "the owner said wait");
  expect([asked.code, (await w.deps.registry.read(lane.key))?.status]).toEqual([3, "working"]);
  expect(await w.sweep(120)).toEqual([
    "idle prompt without Working or a fresh report; a pause was asked for, so it is not told to go on",
  ]);
  expect(w.wakes()).toEqual([]);
  expect((await resumeLane(w.deps, lane, "go on")).code).toBe(0);
  await w.sweep(5);
  expect(w.wakes()).toHaveLength(1);
});

test("a close leaves no pause request behind", async () => {
  w.show(STOPPED);
  const done = join(state.dir, "done.md");
  writeFileSync(done, "done");
  const ready = { ...lane, done: `file ${done}` };
  await pauseLane(w.deps, ready, "wait");
  expect(pauseAsked(state.dir, lane.key)).toBe(true);
  expect((await closeLane(w.deps, ready, "done")).closed).toBe(true);
  expect(pauseAsked(state.dir, lane.key)).toBe(false);
});

test("a lane that is paused while its pane is read is not typed into", async () => {
  w.show(STOPPED);
  await w.sweep(15);
  let reads = 0;
  // The sweep reads the pane first, and the wake once more before it types.
  await w.sweep(5, async (argv, opts) => {
    if (argv.includes("read") && ++reads === 2) await w.deps.registry.write({ ...lane, status: "paused" });
    return w.deps.run(argv, opts);
  });
  expect(reads).toBe(2);
  expect(w.wakes()).toEqual([]);
  expect((await w.deps.registry.read(lane.key))?.status).toBe("paused");
});

test("a message that was not typed is tried again on the next sweep", async () => {
  w.show(STOPPED);
  const refuse: Runner = async (argv, opts) =>
    argv.includes("send") ? { code: 9, out: "", err: "blocked" } : w.deps.run(argv, opts);
  await w.sweep(25, refuse);
  expect((await w.deps.registry.read(lane.key))?.wakes).toBeUndefined();
  await w.sweep(5);
  expect(w.wakes()).toHaveLength(1);
});

/** The turn a message starts is seen at work, and then fails like the one before. */
const retry = async () => {
  w.show(" Working (3m 2s)\n❯ ", "working");
  const lines = await w.sweep(5);
  w.show(STOPPED);
  return [...lines, ...(await w.sweep(5))];
};

test("a try that is seen at work and fails is still one of the six, 20 minutes apart, and prints no new stall", async () => {
  w.show(STOPPED);
  const lines = await w.sweep(20);
  for (let i = 0; i < 30; i++) lines.push(...(await retry()));
  expect(w.wakes()).toHaveLength(6);
  expect(lines).toEqual([
    "idle prompt without Working or a fresh report",
    "still stopped after 6 messages to go on; no more are sent",
  ]);
});

test("a lane that went on after a message and then stops for another reason is named again", async () => {
  w.show(STOPPED);
  await w.sweep(20);
  w.show(" Working (3m 2s)\n❯ ", "working");
  await w.sweep(5);
  w.show(`Error: compaction failed\n${box("", "idle")}`, "idle");
  expect(await w.sweep(30)).toEqual(["compaction failed"]);
  expect(w.wakes()).toHaveLength(1);
});

test("a lane that reported since its last message is counted anew", async () => {
  w.show(STOPPED);
  await w.sweep(140);
  expect(w.wakes()).toHaveLength(6);
  new Reports(state.dir).report(lane.key, "milestone", "went on", w.clock.at + 60_000);
  expect(await w.sweep(25)).toEqual(["idle prompt without Working or a fresh report"]);
  expect(w.wakes()).toHaveLength(7);
});

test("a pause that was typed but not confirmed is lifted only once the goal reads active", async () => {
  w.show(" Working (3m 2s)\n❯ ", "working");
  expect((await pauseLane(w.deps, lane, "wait")).lines[0]).toContain("PAUSE_UNVERIFIED");
  // Asked once more, now of a lane that takes no text: the first command still stands.
  const refuse: Runner = async (argv, opts) =>
    argv.includes("send") ? { code: 9, out: "", err: "blocked" } : w.deps.run(argv, opts);
  expect((await pauseLane({ ...w.deps, run: refuse }, lane, "wait")).code).toBe(3);
  expect((await resumeLane(w.deps, lane, "go on")).lines[0]).toContain("RESUME_UNVERIFIED");
  expect(pauseAsked(state.dir, lane.key)).toBe(true);
  const run: Runner = async (argv, opts) => {
    const sent = await w.deps.run(argv, opts);
    if (argv.at(-1) === "/goal resume") w.show(" Goal active\n Working (3m 2s)\n❯ ", "working");
    return sent;
  };
  const lifted = await resumeLane({ ...w.deps, run }, lane, "go on");
  expect([lifted.code, lifted.lines[0]]).toEqual([0, expect.stringContaining("its unconfirmed pause is lifted")]);
  expect(pauseAsked(state.dir, lane.key)).toBe(false);
});
