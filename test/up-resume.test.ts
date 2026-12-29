import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { captureIo } from "./inbox-setup.ts";
import { hc, herdrRestarted, idIn, running, setup } from "./up-resume-setup.ts";
import { printRoles, upResume } from "../src/up-resume.ts";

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
    const [lead = "", duty = "", ...loops] = sent();
    // The same commands, and for an agent one text with them: the engine holds a turn that was cut off until someone speaks.
    expect([lead, duty].map((line) => line.split(" -- ")[0])).toEqual(first.slice(0, 2));
    expect([lead, duty].map((line) => line.split("[RESTARTED]").length)).toEqual([2, 2]);
    expect(loops).toEqual(first.slice(2));
    expect(first.join("\n")).not.toContain("[RESTARTED]");
    expect(JSON.parse(readFileSync(join(d.store.root, "up.json"), "utf8"))).toMatchObject({ cwd: "/w" });
    expect(d.store.roles()).toMatchObject({ lead: hc("t5"), "hourly-loop": hc("t8") });
  });

  test("run again it opens and types nothing; one role that is down comes back alone", async () => {
    const { w, resume, sent } = setup("hc");
    await resume("/w");
    w.hc.terminals.forEach((t) => (t.foreground = running));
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
    expect(d.store.queued(hc("t5")).map((m) => m.text)).toEqual(["while you were away"]);
    expect(d.store.queued(hc("t1"))).toEqual([]);
    // An address used again by another terminal must not be led to the lead.
    expect(d.store.forwardOf(hc("t1"))).toBeUndefined();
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
    w.hc.terminals.forEach((t) => (t.foreground = running));
    expect((await resume())[0]).toBe("KEPT lead hc:t1");
    refused = Number.MAX_SAFE_INTEGER;
    expect((await resume()).slice(0, 4).map((line) => line.split(" ")[0])).toEqual(Array(4).fill("FAILED"));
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

  test("herdr answers before it has its panes back: a role is not opened beside the one that comes back", async () => {
    let looks = 0;
    // Filled once the roles are up; the pause is also called while they come up.
    const back: (() => void)[] = [];
    const { w, resume } = setup("herdr", async () => {
      if (++looks === 5) for (const put of back) put();
    });
    await resume("/w");
    for (const [id, pane] of w.panes) back.push(() => w.panes.set(id, { ...pane, foreground: [running] }));
    w.panes.clear();
    looks = 0;
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead w1:p2",
      "KEPT duty w1:p3",
      "KEPT duty-loop w1:p4",
      "KEPT hourly-loop w1:p5",
    ]);
  });

  test("the roles come back where herdr put a bare omo or a shell after its restart, once no turn runs there", async () => {
    const { w, d, id, reopened, setStatus } = await herdrRestarted();
    let waits = 0;
    setStatus("working");
    const sleep = async () => {
      if (++waits === 20) setStatus("idle");
    };
    const done = await upResume(d, undefined, { sleep, isDirectory: () => true });
    expect(done.map(({ role, did }) => `${role} ${did}`)).toEqual([
      "lead resumed",
      "duty kept",
      "duty-loop resumed",
      "hourly-loop kept",
    ]);
    expect(waits).toBeGreaterThanOrEqual(20);
    // Only the bare omo is closed; whose the shell is, nothing shows.
    expect(reopened.map((pane) => w.panes.has(pane))).toEqual([false, true]);
    const [command = ""] = w.panes.get(String(done[0]?.ref?.id))?.ran ?? [];
    expect(idIn(command)).toBe(id);
    expect(command).toContain(" -- '[RESTARTED] ");
  });

  test("what the replaced omo watched is stopped after it has ended, and nothing else is", async () => {
    const { w, d, setStatus } = await herdrRestarted();
    setStatus("idle");
    const kills: string[] = [];
    const exec: typeof d.exec = async (cmd, argv, options) => {
      const said = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (cmd === "kill") kills.push(`${argv.join(" ")} pane=${w.panes.has("w1:p2")}`);
      if (cmd === "kill") return said("");
      if (cmd !== "ps" || !argv.includes("pid=,ppid=,command=")) return await d.exec(cmd, argv, options);
      const watch = "1601 101 tail -n 0 -F /tmp/build.log\n1602 1 tail -n 0 -F /tmp/other.log";
      return said(w.panes.has("w1:p2") ? `100 1 -zsh\n101 100 ${w.commands.split("\n")[0]}\n${watch}` : watch);
    };
    await upResume({ ...d, exec }, undefined, { sleep: async () => {}, isDirectory: () => true });
    expect(kills).toEqual(["-TERM 1601 pane=false"]);
  });

  test("a role whose replaced omo still has work under it is left as it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dori-up-"));
    const rule = "─".repeat(12);
    for (const [row, why] of [
      [" ⠇ child one · running", /running child tasks$/],
      ["", /running a command, pid 1601$/],
    ] as const) {
      const { w, d, id } = await herdrRestarted(undefined, dir);
      const screen = ["done.", rule, "❯", rule, row, "~/repo"].join("\n");
      Object.assign(w.panes.get("w1:p2") ?? {}, { status: "working", screen });
      mkdirSync(join(dir, "extensions", "terminal"), { recursive: true });
      const record = JSON.stringify({ backgroundSessions: [{ runtime: { pid: 1601 } }] });
      writeFileSync(join(dir, "extensions", "terminal", `${id}.json`), record);
      const table = `101 100 ${w.commands.split("\n")[0]}\n1601 101 bun run build`;
      const exec: typeof d.exec = async (cmd, argv, options) =>
        cmd === "ps" && argv.includes("pid=,ppid=,command=")
          ? { code: 0, stdout: table, stderr: "" }
          : await d.exec(cmd, argv, options);
      const [lead] = await upResume({ ...d, exec }, undefined, { sleep: async () => {}, isDirectory: () => true });
      expect(lead).toMatchObject({ did: "failed", why: expect.stringMatching(why) });
      expect(w.panes.has("w1:p2")).toBe(true);
    }
    rmSync(dir, { recursive: true });
  });

  test("a pane whose omo was replaced while its turn was waited for is not closed", async () => {
    const { w, d, setStatus } = await herdrRestarted();
    setStatus("working");
    const sleep = async () => {
      Object.assign(w.panes.get("w1:p2") ?? {}, { foreground: [{ name: "omo", argv: ["omo", "--model", "m2"] }] });
      setStatus("idle");
    };
    const [lead] = await upResume(d, undefined, { sleep, isDirectory: () => true });
    expect(lead).toMatchObject({ did: "failed", why: "something else runs in its terminal by now" });
    expect(w.panes.has("w1:p2")).toBe(true);
  });

  test("a pane with another session, or whose session runs elsewhere too, is left as it is", async () => {
    const other = await herdrRestarted("0000000a-0000-4000-8000-000000000000");
    const { code, out } = await captureIo(async () =>
      printRoles(other.d, await upResume(other.d, undefined, { sleep: async () => {} })) ? 0 : 1,
    );
    expect(code).toBe(1);
    expect(out).toContain("LEFT lead w1:p2: its terminal does not show the role; close it and run this again");
    expect(other.w.panes.has("w1:p2")).toBe(true);

    const twice = await herdrRestarted();
    twice.alsoRuns(`omo --session ${twice.id}`);
    const [lead] = await upResume(twice.d, undefined, { sleep: async () => {}, isDirectory: () => true });
    expect(lead).toMatchObject({ role: "lead", did: "failed" });
    expect(lead?.why).toContain("in another terminal");
    expect(twice.w.panes.has("w1:p2")).toBe(true);
  });
});
