import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { printRoles, upResume } from "../src/up-resume.ts";
import type { SessionRef, TerminalKind } from "../src/runtime/types.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

const setup = (runtime: TerminalKind, alive: (pid: number) => boolean = () => false, sleep = async () => {}) => {
  const w = new World();
  const d = w.deps({ runtime });
  const resume = async (cwd?: string) => {
    const { out } = await captureIo(async () => {
      printRoles(d, await upResume(d, cwd, { sleep, alive }));
      return 0;
    });
    return out.split("\n").map((line) => line.split(" ").slice(0, 3).join(" "));
  };
  const sent = () => w.hc.calls.filter((c) => c[0] === "send").map((c) => String(c.at(-1)));
  /** What a reboot leaves on hc: every terminal finished. */
  const reboot = () => {
    for (const t of w.hc.terminals.values()) t.state = "finished";
    w.hc.calls.length = 0;
  };
  return { w, d, resume, sent, reboot };
};
const idIn = (command: string | undefined): string | undefined =>
  /--session-id '([0-9a-f-]{36})'/.exec(command ?? "")?.[1];
const hc = (id: string): SessionRef => ({ runtime: "hc", id });

describe("dori up --resume", () => {
  test("after a reboot all four roles are back, the lead and duty in the conversation they had, in the same directory", async () => {
    const { d, resume, sent, reboot } = setup("hc");
    expect(await resume("/w")).toEqual([
      "OPENED lead hc:t1",
      "OPENED duty hc:t2",
      "OPENED duty-loop hc:t3",
      "OPENED hourly-loop hc:t4",
      "UP runtime=hc lead=hc:t1",
    ]);
    const first = sent();
    expect([idIn(first[0]), idIn(first[1])]).toEqual([expect.any(String), expect.any(String)]);
    expect(idIn(first[0])).not.toBe(idIn(first[1]));
    reboot();
    expect((await resume()).slice(0, 4)).toEqual([
      "RESUMED lead hc:t5",
      "RESUMED duty hc:t6",
      "RESUMED duty-loop hc:t7",
      "RESUMED hourly-loop hc:t8",
    ]);
    expect(sent()).toEqual(first);
    expect(JSON.parse(readFileSync(join(d.store.root, "up.json"), "utf8"))).toMatchObject({ cwd: "/w" });
    expect(d.store.roles()).toMatchObject({ lead: hc("t5"), "hourly-loop": hc("t8") });
    // The lead learns that its monitors are gone.
    expect(d.store.queued(hc("t5")).map((m) => m.text)).toEqual([expect.stringContaining("[RESTARTED]")]);
  });

  test("run again it opens and types nothing; one role that is down comes back alone", async () => {
    const { w, resume, sent } = setup("hc");
    await resume("/w");
    w.hc.terminals.forEach((t) => (t.foreground = { name: "bun", argv: ["bun"], pid: 7 }));
    w.hc.calls.length = 0;
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead hc:t1",
      "KEPT duty hc:t2",
      "KEPT duty-loop hc:t3",
      "KEPT hourly-loop hc:t4",
    ]);
    expect(sent()).toEqual([]);
    w.hc.terminals.get("t3")!.state = "finished";
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead hc:t1",
      "KEPT duty hc:t2",
      "RESUMED duty-loop hc:t5",
      "KEPT hourly-loop hc:t4",
    ]);
  });

  test("messages that waited for the lead go to its new session, once", async () => {
    const { d, resume, reboot } = setup("hc");
    await resume("/w");
    d.store.enqueue(hc("t1"), { at: 5, from: "lane", text: "while you were away" });
    reboot();
    await resume();
    expect(d.store.queued(hc("t5")).map((m) => m.text)).toEqual([
      "while you were away",
      expect.stringContaining("[RESTARTED]"),
    ]);
    expect(d.store.queued(hc("t1"))).toEqual([]);
    // An address used again by another terminal must not be led to the lead.
    expect(d.store.forwardOf(hc("t1"))).toBeUndefined();
  });

  test("herdr brings panes back as bare shells: each role starts again in its own pane, in the same workspace", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    const ran = () => [...w.panes.values()].map((p) => p.ran);
    const first = ran();
    for (const p of w.panes.values()) p.ran = [];
    expect((await resume()).slice(0, 4)).toEqual([
      "RESUMED lead w1:p2",
      "RESUMED duty w1:p3",
      "RESUMED duty-loop w1:p4",
      "RESUMED hourly-loop w1:p5",
    ]);
    expect(ran()).toEqual(first);
    // A foreground herdr cannot report is doubt: nothing is typed into a pane that may be working.
    for (const p of w.panes.values()) p.ran = [];
    w.processInfoFails = true;
    expect((await resume()).slice(0, 4).every((line) => line.startsWith("KEPT "))).toBe(true);
    expect(ran().flat()).toEqual([]);
    expect(d.store.roles().lead).toEqual({ runtime: "herdr", id: "w1:p2" });
  });

  test("an agent herdr reopened by itself has no instructions: it is replaced by the role, in that same session", async () => {
    let looks = 3;
    const { w, d, resume } = setup("herdr", () => looks-- > 0);
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    const file = "/s/2026-12-28T04-52-11-133Z_01a2bafd-e4fd-7851-91c8-d659477d2eef.jsonl";
    const lead = w.panes.get("w1:p2")!;
    lead.foreground = [{ name: "omo", argv: ["/opt/omo", "--session", file] }];
    for (const id of ["w1:p3", "w1:p4", "w1:p5"]) w.panes.get(id)!.foreground = "bun";
    lead.status = "working";
    expect((await resume())[0]).toBe("BUSY lead w1:p2:");
    lead.status = "idle";
    w.calls.length = 0;
    expect((await resume()).slice(0, 2)).toEqual(["RESUMED lead w1:p6", "KEPT duty w1:p3"]);
    expect(looks).toBeLessThan(0);
    const steps = w.calls
      .filter((c) => /^(workspace create|pane (close|run))/.test(c.argv.join(" ")))
      .map((c) => c.argv);
    expect(steps.map((a) => a.slice(0, 3).join(" "))).toEqual([
      "workspace create --label",
      "pane close w1:p2",
      "pane run w1:p6",
    ]);
    expect(idIn(steps[2]?.[3])).toBe("01a2bafd-e4fd-7851-91c8-d659477d2eef");
    expect(steps[2]?.[3]).toContain("--append-system-prompt");
  });

  test("just after a boot herdr cannot name the process, then shows a shell, then the agent it reopened", async () => {
    const boot: (() => void)[] = [];
    const { w, d, resume } = setup("herdr", undefined, async () => boot.shift()?.());
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    const lead = w.panes.get("w1:p2")!;
    for (const id of ["w1:p3", "w1:p4", "w1:p5"]) w.panes.get(id)!.foreground = "bun";
    w.processInfoFails = true;
    boot.push(
      () => {
        w.processInfoFails = false;
        lead.foreground = "-bash";
      },
      () =>
        (lead.foreground = [
          { name: "omo", argv: ["omo", "--session", "/s/x_01a2bafd-e4fd-7851-91c8-d659477d2eef.jsonl"] },
        ]),
    );
    w.calls.length = 0;
    expect((await resume()).slice(0, 2)).toEqual(["RESUMED lead w1:p6", "KEPT duty w1:p3"]);
    expect(w.calls.filter((c) => c.argv[1] === "run").map((c) => c.argv[2])).toEqual(["w1:p6"]);
  });

  test("a runtime that does not answer yet is waited for, and never read as every session gone", async () => {
    const { w, d, resume } = setup("hc");
    await resume("/w");
    const real = w.hc.exec;
    let refused = 3;
    Object.assign(w.hc, {
      exec: (async (cmd, argv) =>
        refused-- > 0 ? { code: 5, stdout: "", stderr: "no core" } : real(cmd, argv)) as typeof real,
    });
    w.hc.terminals.forEach((t) => (t.foreground = { name: "bun", argv: ["bun"], pid: 7 }));
    expect((await resume())[0]).toBe("KEPT lead hc:t1");
    refused = Number.MAX_SAFE_INTEGER;
    await expect(resume()).rejects.toThrow();
    expect(d.store.roles().lead).toEqual(hc("t1"));
    expect(existsSync(join(d.store.root, "up.lock"))).toBe(false);
  });

  test("roles opened by a plain up come back, and the output says their conversation did not", async () => {
    const { d, resume, reboot } = setup("hc");
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    reboot();
    expect((await resume()).slice(0, 3)).toEqual([
      "NEW-CONVERSATION lead hc:t5",
      "NEW-CONVERSATION duty hc:t6",
      "RESUMED duty-loop hc:t7",
    ]);
    expect(readFileSync(join(d.store.root, "up.json"), "utf8")).toContain('"lead"');
  });
});
