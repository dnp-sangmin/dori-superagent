import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { acquire, release } from "../src/loop-lock.ts";
import { href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { hc, idIn, running, setup } from "./up-resume-setup.ts";
import { ANSWER_MS, answersIn } from "../src/up-pane.ts";
import { printRoles, upResume } from "../src/up-resume.ts";

describe("dori up --resume: whose session, whose pane", () => {
  test("a role that something else moved since does not get the old conversation back", async () => {
    const { d, resume, sent, reboot } = setup("hc");
    await resume(d.store.root);
    const first = idIn(sent()[0]);
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    reboot();
    expect((await resume()).slice(0, 2)).toEqual(["NEW-CONVERSATION lead hc:t9", "NEW-CONVERSATION duty hc:t10"]);
    expect(idIn(sent()[0])).not.toBe(first);
    // `dori role lead REF` and `dori migrate --role lead` leave up.json as it is.
    d.store.setRole("lead", hc("t9"));
    const lead = idIn(sent()[0]);
    d.store.setRole("lead", hc("tz"));
    reboot();
    expect((await resume())[0]).toMatch(/^NEW-CONVERSATION lead /);
    expect(idIn(sent()[0])).not.toBe(lead);
  });

  test("a plain up leaves its directory for the first boot", async () => {
    const { w, d, resume, reboot } = setup("hc");
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    reboot();
    await resume();
    const cwds = w.hc.calls.filter((c) => c.includes("--cwd")).map((c) => c[c.indexOf("--cwd") + 1]);
    expect(new Set(cwds)).toEqual(new Set([d.store.root]));
  });

  test("a run cut off while a role moved is finished: the new terminal, and the messages of the old one", async () => {
    const { w, d, resume } = setup("hc");
    await resume("/w");
    for (const t of w.hc.terminals.values()) t.foreground = running;
    const file = join(d.store.root, "up.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    state.sessions.lead.refs = ["hc:t0", "hc:t1"];
    writeFileSync(file, JSON.stringify(state));
    d.store.setRole("lead", hc("t0"));
    d.store.enqueue(hc("t0"), { at: 1, from: "cli", text: "waited" });
    expect((await resume())[0]).toBe("KEPT lead hc:t1");
    expect(d.store.roles().lead).toEqual(hc("t1"));
    expect(d.store.queued(hc("t1")).map((m) => m.text)).toEqual(["waited"]);
    expect(JSON.parse(readFileSync(file, "utf8")).sessions.lead.refs).toEqual(["hc:t1"]);
  });

  test("nothing is typed where an agent may live: a shell beside it, an empty list, an agent suspended behind its shell", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    const omo = { name: "omo", argv: ["omo"] };
    const shell = { name: "zsh", argv: ["zsh", "-i"] };
    for (const id of ["w1:p3", "w1:p4", "w1:p5"]) w.panes.get(id)!.foreground = [running];
    const lead = w.panes.get("w1:p2")!;
    for (const [status, foreground] of [
      ["shell", [omo, shell]],
      ["shell", []],
      ["idle", [shell]],
      ["shell", [{ name: "bash", argv: ["bash", "deploy.sh"] }]],
      ["idle", [{ name: "omo", argv: ["omo", "--session", "notes"] }]],
    ] as const) {
      Object.assign(lead, { status, foreground, ran: [] });
      expect((await resume())[0]).toBe("UNSURE lead w1:p2:");
      expect(lead.ran).toEqual([]);
    }
    Object.assign(lead, { status: "shell", foreground: [shell] });
    w.jobs = "  1 Ss\n  100 T\n";
    expect((await resume())[0]).toBe("UNSURE lead w1:p2:");
    w.jobs = "";
    const exec = d.exec;
    Object.assign(d, { exec: async () => Promise.reject(new Error("no ps here")) });
    expect((await resume())[0]).toBe("UNSURE lead w1:p2:");
    Object.assign(d, { exec });
    expect((await resume())[0]).toBe("RESUMED lead w1:p2");
  });

  test("hc goes on calling a suspended agent idle: its shell is not typed into, one with nothing behind it is", async () => {
    const { w, resume, sent } = setup("hc");
    await resume("/w");
    for (const t of w.hc.terminals.values()) t.foreground = running;
    const lead = w.hc.terminals.get("t1")!;
    lead.foreground = { name: "zsh", argv: ["-zsh"], pid: 900 };
    w.hc.calls.length = 0;
    w.jobs = "900 T+\n";
    expect((await resume())[0]).toBe("UNSURE lead hc:t1:");
    expect(sent()).toEqual([]);
    w.jobs = "900 S\n";
    expect((await resume())[0]).toBe("RESUMED lead hc:t1");
  });

  test("a conversation comes back in its own directory, whatever directory is given later", async () => {
    const { w, resume, reboot } = setup("hc");
    await resume("/a");
    reboot();
    await resume("/b");
    const cwds = w.hc.calls.filter((c) => c.includes("--cwd")).map((c) => c[c.indexOf("--cwd") + 1]);
    expect(cwds).toEqual(["/a", "/a", "/b", "/b"]);
  });

  test("a runtime that is down keeps only its own roles down, and is said", async () => {
    const { w, d, resume, reboot } = setup("hc");
    await resume("/w");
    d.store.setRole("lead", href("w9:p9"));
    reboot();
    const { exec } = w;
    w.exec = async (cmd, argv, options) =>
      cmd === "herdr" ? { code: 1, stdout: "", stderr: "no herdr server" } : exec(cmd, argv, options);
    const { code, out } = await captureIo(async () =>
      printRoles(d, await upResume(d, undefined, { sleep: async () => {}, isDirectory: () => true })) ? 0 : 1,
    );
    expect(code).toBe(1);
    expect(out).toMatch(/^UNREACHABLE lead w9:p9: .*no herdr server/);
    expect(out).toContain("RESUMED duty hc:t5");
    expect(out).toContain("RESUMED hourly-loop hc:t7");
    expect(d.store.roles().lead).toEqual({ runtime: "herdr", id: "w9:p9" });
  });

  test("a role that fails does not keep the others down, and the next run finishes it", async () => {
    const { w, d, resume, reboot } = setup("hc");
    await resume("/w");
    d.store.enqueue(hc("t1"), { at: 1, from: "cli", text: "waited" });
    reboot();
    const free = d.store.lockInbox(hc("t1"), d.now());
    const first = await resume();
    expect(first.slice(0, 2)).toEqual(["FAILED lead hc:t5:", "RESUMED duty hc:t6"]);
    free?.();
    // The lead is at work by now; it still has to hear that its monitors are gone, once.
    for (const t of w.hc.terminals.values()) t.foreground = running;
    expect((await resume())[0]).toBe("KEPT lead hc:t5");
    const texts = d.store.queued(hc("t5")).map((m) => m.text);
    expect(texts).toContain("waited");
    expect(texts.filter((text) => text.startsWith("[RESTARTED]"))).toHaveLength(1);
  });

  test("a command that ends at once is said, and the lead is told of the restart once however often it is tried", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    for (const p of w.panes.values()) p.foreground = [running];
    w.panes.get("w1:p2")!.foreground = "-bash";
    w.stuck = true;
    expect((await resume()).slice(0, 2)).toEqual(["FAILED lead w1:p2:", "KEPT duty w1:p3"]);
    expect((await resume())[0]).toBe("FAILED lead w1:p2:");
    expect(d.store.queued(href("w1:p2"))).toHaveLength(1);
    w.stuck = false;
    expect((await resume())[0]).toBe("RESUMED lead w1:p2");
    expect(d.store.queued(href("w1:p2"))).toHaveLength(1);
  });

  test("a directory that is gone, or a process table nobody can read, leaves the role down and says so", async () => {
    const { w, d, resume, reboot } = setup("hc");
    await resume("/w");
    reboot();
    const file = join(d.store.root, "up.json");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll('"cwd": "/w"', '"cwd": "/gone"'));
    expect((await resume())[0]).toBe("FAILED lead hc:t1:");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("/gone", "/w"));
    const exec = d.exec;
    Object.assign(d, { exec: async () => Promise.reject(new Error("no ps here")) });
    expect((await resume())[0]).toBe("FAILED lead hc:t1:");
    Object.assign(d, { exec });
    expect((await resume())[0]).toMatch(/^RESUMED lead /);
    expect(w.hc.terminals.size).toBeGreaterThan(4);
  });

  test("a first start that was cut off is not started a second time beside itself", async () => {
    const { w, d, resume } = setup("hc");
    const id = "01a2bafd-e4fd-7851-91c8-d659477d2eef";
    writeFileSync(
      join(d.store.root, "up.json"),
      JSON.stringify({ cwd: "/w", sessions: { lead: { id, cwd: "/w", refs: [] } } }),
    );
    w.commands = `omo --session-id ${id} --append-system-prompt /p\n`;
    expect((await resume())[0]).toBe("FAILED lead -:");
    w.commands = "";
    expect((await resume())[0]).toBe("OPENED lead hc:t4");
  });

  test("roles on two runtimes: one does not get the other's group", async () => {
    const { w, d, resume } = setup("hc");
    await resume("/w");
    d.store.setRole("duty", href("w9:p9"));
    w.calls.length = 0;
    expect((await resume())[1]).toMatch(/^NEW-CONVERSATION duty w/);
    expect(w.calls.find((c) => c.argv[0] === "tab")?.argv).not.toContain("--workspace");
  });

  test("a second one is refused while the first works, and the command passes its directory on", async () => {
    const { d } = setup("hc");
    const lock = join(d.store.root, "up.lock");
    const held = acquire(d, lock);
    const run = () => captureIo(() => main(["up", "--resume", "--cwd", d.store.root], d));
    await expect(run()).rejects.toThrow("another dori up runs in this home");
    expect(d.store.roles()).toEqual({});
    if ("nonce" in held) release(d, held.nonce, lock);
    expect((await run()).out).toContain("OPENED lead hc:t1");
    expect(JSON.parse(readFileSync(join(d.store.root, "up.json"), "utf8")).cwd).toBe(d.store.root);
  });

  test("a runtime that never answers is an error, and an answer in time is passed on", async () => {
    await expect(answersIn(5, new Promise(() => {}))).rejects.toThrow("no answer in 0.005 s");
    expect(await answersIn(ANSWER_MS, Promise.resolve("here"))).toBe("here");
  });
});
