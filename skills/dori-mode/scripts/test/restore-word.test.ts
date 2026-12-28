import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Lane } from "../src/registry.ts";
import { type ReportKind, Reports } from "../src/reports.ts";
import { restoreLanes } from "../src/restore.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { herdr, lane, restoreWorld, type RestoreWorld, sessionPath, sid, starts } from "./restore-world.ts";

// The engine holds a turn that was cut off until someone speaks. The word goes with the command that opens the lane, so it
// can neither reach another terminal nor go to a lane that is up.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const AT = "2026-01-01T11:59:00.000Z";
const refused = { status: "not-done" as const, objection: { at: AT, reasons: ["no PR", "it's `dirty`"] } };
type Kind = {
  readonly over?: Partial<Lane>;
  readonly report?: ReportKind;
  readonly goal?: string;
  readonly words: 0 | 1;
};
const KINDS: Readonly<Record<string, Kind>> = {
  working: { words: 1 },
  "working with a goal": { goal: "active", words: 1 },
  "after a milestone": { report: "milestone", words: 1 },
  "with a refused claim": { over: refused, words: 1 },
  "with a refused done report": { over: refused, report: "done", words: 1 },
  "with a question": { report: "question", words: 0 },
  "with a blocker or a reached ceiling": { report: "blocker", words: 0 },
  halted: { report: "halted", words: 0 },
  "done by its report": { report: "done", words: 0 },
  "done-claimed": { over: { status: "done-claimed" }, words: 0 },
  paused: { over: { status: "paused" }, words: 0 },
  "paused without a confirmation": { goal: "paused", words: 0 },
};
const setUp = async ({ over, report, goal }: Kind) => {
  await w.register(lane(1, over));
  if (report) new Reports(w.deps().config.stateDir).report("lane-1", report, "text", Date.parse(AT));
  if (!goal) return;
  const dir = join(sessionDirFor(w.deps().config.sessionsDir, "/repo"), "extensions", "goal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sid(1)}.json`), JSON.stringify({ version: 1, goal: { status: goal } }));
};
const PANES = {
  "whose pane is gone": [],
  "that herdr reopened bare": [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }],
  "that is alive": [{ id: "w1:p1", cmd: `omo --model m1 --session ${sid(1)}` }],
};
for (const [name, kind] of Object.entries(KINDS))
  for (const [place, panes] of Object.entries(PANES)) {
    const words = place === "that is alive" ? 0 : kind.words;
    test(`a lane ${name}, ${place}, gets ${words} words, however often restore runs`, async () => {
      await setUp(kind);
      const d = herdr(w, [...panes]);
      for (let i = 0; i < 3; i++) await restoreLanes(d, { paused: true });
      expect(starts(w).filter((line) => line.includes("[LEAD]"))).toHaveLength(words);
    });
  }

test("the word is one argument after the session, and a refused claim is in it", async () => {
  await setUp({ over: refused, words: 1 });
  expect((await restoreLanes(herdr(w, []))).lines).toEqual(["OPENED lane-1 herdr:w1:p51"]);
  const [line = ""] = starts(w);
  expect(line).toStartWith(`omo --model m1 --session ${sid(1)} -- '[LEAD] `);
  expect(line).toContain("Your done claim was refused: no PR; it'\\''s `dirty`.");
  expect(line).not.toContain("\n");
});

test("a lane that is not told to go on is named with the reason", async () => {
  await setUp({ report: "question", words: 0 });
  expect(await restoreLanes(herdr(w, []))).toEqual({
    exitCode: 0,
    lines: ["OPENED lane-1 herdr:w1:p51, not told to go on: its last report is question"],
  });
});
