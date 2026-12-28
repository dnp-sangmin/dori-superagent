import { afterEach, beforeEach, expect, test } from "bun:test";
import { freshnessTick } from "../src/freshness.ts";
import { Reports } from "../src/reports.ts";
import type { Lane } from "../src/registry.ts";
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
