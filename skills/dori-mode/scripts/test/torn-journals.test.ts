import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { Checkpoints } from "../src/checkpoints.ts";
import { Reports } from "../src/reports.ts";
import { withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
let state: ReturnType<typeof withState>;

beforeEach(() => {
  state = withState();
});

afterEach(() => state.done());

test("a report cut off mid-write costs only itself", () => {
  const reports = new Reports(state.dir);
  reports.report("lane-a", "milestone", "before", T0);
  appendFileSync(reports.path("lane-a"), '{"type":"report","key":"lane-a","ki');
  expect(reports.read("lane-a")?.lastReport?.text).toBe("before");
  reports.report("lane-a", "blocker", "after", T0 + 1);
  expect(reports.read("lane-a")).toMatchObject({ state: "blocked", lastReport: { text: "after" } });
});

test("a checkpoint cut off mid-write costs only itself", () => {
  const journal = new Checkpoints(state.dir);
  const input = { result: "ok", evidence: [], remoteEffects: [] };
  journal.write("lane-a", { ...input, step: "before" }, T0);
  appendFileSync(journal.path("lane-a"), '{"key":"lane-a","at":"2026');
  journal.write("lane-a", { ...input, step: "after" }, T0 + 1);
  expect(journal.read("lane-a").map((c) => c.step)).toEqual(["before", "after"]);
});
