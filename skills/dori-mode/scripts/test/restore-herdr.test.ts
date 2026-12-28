import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { restoreLanes } from "../src/restore.ts";
import { PS_ARGV, sessionDirFor } from "../src/session-id.ts";
import { done, herdr, inPane, restoreWorld, type RestoreWorld, sessionPath, plain, sid } from "./restore-world.ts";

// herdr keeps its pane ids over a restart and reopens the agents itself, as a bare `omo --session <file>`.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("an omo that herdr brought back without the lane's flags is closed before the lane opens with them", async () => {
  await w.register(inPane(1, "w1:p1"), inPane(2, "w1:p2"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }, { id: "w1:p2" }]);

  const first = await restoreLanes(d);
  const second = await restoreLanes(d);

  expect([first.exitCode, ...plain(first.lines)]).toEqual([0, "WOKEN lane-1", "WOKEN lane-2"]);
  expect(plain(second.lines)).toEqual(["LIVE lane-1", "LIVE lane-2"]);
  expect(done(w, "close").sort()).toEqual(["w1:p1", "w1:p2"]);
  const at = (verb: string, part: string) =>
    w.world.calls.findIndex((c) => c[2] === verb && c.slice(3).join(" ").includes(part));
  expect(at("close", "w1:p1")).toBeLessThan(at("run", sid(1)));
});

test("a lane that runs with its flags is left alone, though its session was opened by a path", async () => {
  await w.register(inPane(1, "w1:p1"));
  const r = await restoreLanes(
    herdr(w, [{ id: "w1:p1", cmd: `/x/omo --no-ask-user --model m --session ${sessionPath(1)}` }]),
  );
  expect(r).toEqual({ exitCode: 0, lines: ["LIVE lane-1 herdr:w1:p1"] });
  expect(done(w, "close")).toEqual([]);
});

test("a bare omo in the middle of a turn is named and not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const r = await restoreLanes(
    herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "working" }]),
  );
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("BARE lane-1 herdr:w1:p1 ");
  expect(done(w, "close")).toEqual([]);
});

test("a lane whose run was cut off while its omo was starting is waited for and woken by the next run", async () => {
  await w.register(inPane(1, "w1:p1"));
  const slow = { start: true };
  const d = herdr(w, [{ id: "w1:p1" }], slow);
  const cut = async () => {
    throw new Error("killed here");
  };
  await restoreLanes({ ...d, clock: { ...d.clock, sleep: cut } });
  const shows = async () => {
    slow.start = false;
  };

  const next = await restoreLanes({ ...d, clock: { ...d.clock, sleep: shows } });

  expect(next).toEqual({ exitCode: 0, lines: ["WOKEN lane-1 herdr:w1:p51"] });
  expect(done(w, "run")).toHaveLength(1);
});

test("an agent herdr only remembers after its restart is not a live lane, and a pane it cannot read yet is looked at again", async () => {
  await w.register(inPane(1, "w1:p1"), inPane(2, "w1:p2"));
  const d = herdr(w, [
    { id: "w1:p1", remembered: true },
    { id: "w1:p2", remembered: true },
  ]);
  let unreadable = 3;
  const run: typeof d.run = async (argv, opts) =>
    argv[2] === "process-info" && argv[4] === "w1:p2" && unreadable-- > 0
      ? { code: 1, out: "", err: "timeout" }
      : d.run(argv, opts);

  const r = await restoreLanes({ ...d, run });

  expect([r.exitCode, ...plain(r.lines)]).toEqual([0, "WOKEN lane-1", "WOKEN lane-2"]);
});

test("a bare omo that starts a turn after the plan was made is not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const pane = { id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "idle" };
  const d = herdr(w, [pane]);
  const run: typeof d.run = async (argv, opts) => {
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("FAILED lane-1 BARE in herdr:w1:p1 and working");
  expect(done(w, "close")).not.toContain("w1:p1");
});

test("a bare omo that herdr calls working only for its live monitors is opened again: its screen shows it idle", async () => {
  await w.register(inPane(1, "w1:p1"));
  const rule = "─".repeat(40);
  const cmd = `/x/omo --session ${sessionPath(1)}`;
  const idle = `all done\n${rule}\n❯\n${rule}\n~/work\n`;
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", cmd, status: "working", screen: idle }]));
  expect(r).toEqual({ exitCode: 0, lines: ["WOKEN lane-1 herdr:w1:p51"] });
});

test("a bare omo is not closed while another process holds the lane's session too", async () => {
  await w.register(inPane(1, "w1:p1"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }]);
  const run: typeof d.run = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    return argv[0] === "ps" ? { ...answer, out: `${answer.out}\n77 1 omo --session ${sid(1)}` } : answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r).toEqual({
    exitCode: 1,
    lines: ["ELSEWHERE lane-1 runs as pid 77 too; the omo in herdr:w1:p1 is left alone"],
  });
  expect(done(w, "close")).toEqual([]);
});

test("a closed omo that takes a while to end, with a child of the same name, is waited for", async () => {
  await w.register(inPane(1, "w1:p1"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }]);
  let left = 3;
  const run: typeof d.run = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const closing = done(w, "close").length > 0 && left-- > 0;
    return argv[0] === "ps" && closing
      ? { ...answer, out: `${answer.out}\n1502 1 /x/omo --session ${sessionPath(1)}` }
      : answer;
  };
  expect((await restoreLanes({ ...d, run })).lines).toEqual(["WOKEN lane-1 herdr:w1:p51"]);
});

test("the process table holds this user's processes only", () => {
  expect([...PS_ARGV].slice(0, 3)).toEqual(["ps", "-U", String(process.getuid?.())]);
});

test("a bare omo whose session is kept in another folder than the lane's is not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const other = sessionDirFor(join(w.state.dir, "sessions"), "/elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, `2026-01-01T11-30-00-000Z_${sid(1)}.jsonl`), "{}\n");
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }]));
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("WRONG_FOLDER lane-1 is recorded in /repo");
  expect(done(w, "close")).toEqual([]);
});

test("a bare omo that is in a short turn when its pane is to be closed is waited for", async () => {
  await w.register(inPane(1, "w1:p1"));
  const pane = { id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "idle" };
  const d = herdr(w, [pane]);
  const run: typeof d.run = async (argv, opts) => {
    // The turn starts while the new terminal is being made.
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  let waited = 0;
  const sleep = async () => {
    if (pane.status === "working" && ++waited === 3) pane.status = "done";
  };
  const r = await restoreLanes({ ...d, run, clock: { ...d.clock, sleep } });
  expect(r).toEqual({ exitCode: 0, lines: ["WOKEN lane-1 herdr:w1:p51"] });
  expect(done(w, "close")).toEqual(["w1:p1"]);
});

test("an old record of the lead itself does not keep the lead from hearing", async () => {
  await w.register(inPane(1, "w1:p1"), { ...inPane(2, "w1:p9"), key: "lead" });
  const d = herdr(w, [{ id: "w1:p1" }, { id: "w1:p9", cmd: "/x/omo --model m", status: "idle" }]);
  const r = await restoreLanes({ ...d, config: { ...d.config, leadPane: "w1:p9" } });
  expect(r.lines.filter((line) => line.startsWith("LEAD_NOT_TOLD"))).toEqual([]);
  expect(done(w, "prompt").some((call) => call.includes("w1:p9 [DORI]"))).toBe(true);
});
