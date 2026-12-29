import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { acquire, release } from "../src/loop-lock.ts";
import { href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { idIn, running, setup } from "./up-resume-setup.ts";
import { answersIn } from "../src/up-look.ts";

describe("dori up --resume: whose session, whose pane", () => {
  test("a role that something else moved since does not get the old conversation back", async () => {
    const { d, resume, sent, reboot } = setup("herdr");
    await resume(d.store.root);
    const first = idIn(sent()[0]);
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    reboot();
    expect((await resume()).slice(0, 2)).toEqual(["NEW-CONVERSATION lead w1:p10", "NEW-CONVERSATION duty w1:p11"]);
    expect(idIn(sent()[0])).not.toBe(first);
    // `dori role lead REF` and `dori migrate --role lead` leave up.json as it is.
    d.store.setRole("lead", href("w1:p10"));
    const lead = idIn(sent()[0]);
    d.store.setRole("lead", href("w8:p8"));
    reboot();
    expect((await resume())[0]).toMatch(/^NEW-CONVERSATION lead /);
    expect(idIn(sent()[0])).not.toBe(lead);
  });

  test("a plain up leaves its directory for the first boot", async () => {
    const { w, d, resume, reboot } = setup("herdr");
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    reboot();
    await resume();
    const cwds = w.calls.flatMap(({ argv }) => (argv.includes("--cwd") ? [argv[argv.indexOf("--cwd") + 1]] : []));
    expect(new Set(cwds)).toEqual(new Set([d.store.root]));
  });

  test("a run cut off while a role moved is finished: the new terminal, and the messages of the old one", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    for (const p of w.panes.values()) p.foreground = [running];
    const file = join(d.store.root, "up.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    state.sessions.lead.refs = ["w1:p1", "w1:p2"];
    writeFileSync(file, JSON.stringify(state));
    d.store.setRole("lead", href("w1:p1"));
    d.store.enqueue(href("w1:p1"), { at: 1, from: "cli", text: "waited" });
    expect((await resume())[0]).toBe("KEPT lead w1:p2");
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    expect(d.store.queued(href("w1:p2")).map((m) => m.text)).toEqual(["waited"]);
    expect(JSON.parse(readFileSync(file, "utf8")).sessions.lead.refs).toEqual(["w1:p2"]);
  });

  test("a conversation comes back in its own directory, whatever directory is given later", async () => {
    const { w, resume, reboot } = setup("herdr");
    await resume("/a");
    reboot();
    await resume("/b");
    const cwds = w.calls.flatMap(({ argv }) => (argv.includes("--cwd") ? [argv[argv.indexOf("--cwd") + 1]] : []));
    expect(cwds).toEqual(["/a", "/a", "/b", "/b"]);
  });

  test("a role that fails does not keep the others down, and the next run finishes it", async () => {
    const { w, d, resume, reboot } = setup("herdr");
    await resume("/w");
    d.store.enqueue(href("w1:p2"), { at: 1, from: "cli", text: "waited" });
    reboot();
    const free = d.store.lockInbox(href("w1:p2"), d.now());
    const first = await resume();
    expect(first.slice(0, 2)).toEqual(["FAILED lead w1:p6:", "RESUMED duty w1:p7"]);
    free?.();
    for (const p of w.panes.values()) p.foreground = [running];
    expect((await resume())[0]).toBe("KEPT lead w1:p6");
    expect(d.store.queued(href("w1:p6")).map((m) => m.text)).toEqual(["waited"]);
  });

  test("a command that ends at once is said, its terminal is closed, and the next run tries again", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    for (const p of w.panes.values()) p.foreground = [running];
    w.panes.delete("w1:p2");
    w.stuck = true;
    const before = w.panes.size;
    expect((await resume()).slice(0, 2)).toEqual(["FAILED lead w1:p2:", "KEPT duty w1:p3"]);
    expect(w.panes.size).toBe(before);
    expect(d.store.roles().lead).toEqual(href("w1:p2"));
    w.stuck = false;
    expect((await resume())[0]).toMatch(/^RESUMED lead w/);
  });

  test("a directory that is gone, or a process table nobody can read, leaves the role down and says so", async () => {
    const { d, resume, reboot } = setup("herdr");
    await resume("/w");
    reboot();
    const file = join(d.store.root, "up.json");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll('"cwd": "/w"', '"cwd": "/gone"'));
    expect((await resume())[0]).toBe("FAILED lead w1:p2:");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("/gone", "/w"));
    const exec = d.exec;
    Object.assign(d, { exec: async () => Promise.reject(new Error("no ps here")) });
    expect((await resume())[0]).toBe("FAILED lead w1:p2:");
    Object.assign(d, { exec });
    expect((await resume())[0]).toMatch(/^RESUMED lead /);
  });

  test("a first start that was cut off is not started a second time beside itself", async () => {
    const { w, d, resume } = setup("herdr");
    const id = "01a2bafd-e4fd-7851-91c8-d659477d2eef";
    writeFileSync(
      join(d.store.root, "up.json"),
      JSON.stringify({ cwd: "/w", sessions: { lead: { id, cwd: "/w", refs: [] } } }),
    );
    w.commands = `omo --session-id ${id} --append-system-prompt /p\n`;
    expect((await resume())[0]).toBe("FAILED lead -:");
    w.commands = "";
    expect((await resume())[0]).toBe("OPENED lead w1:p5");
  });

  test("a second one is refused while the first works, and the command passes its directory on", async () => {
    const { d } = setup("herdr");
    const lock = join(d.store.root, "up.lock");
    const held = acquire(d, lock);
    const run = () => captureIo(() => main(["up", "--resume", "--cwd", d.store.root], d));
    await expect(run()).rejects.toThrow("another dori up runs in this home");
    expect(d.store.roles()).toEqual({});
    if ("nonce" in held) release(d, held.nonce, lock);
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    try {
      expect((await run()).out).toContain("OPENED lead w1:p2");
    } finally {
      sleep.mockRestore();
    }
    expect(JSON.parse(readFileSync(join(d.store.root, "up.json"), "utf8")).cwd).toBe(d.store.root);
  });

  test("a runtime that never answers is an error, and an answer in time is passed on", async () => {
    await expect(answersIn(5, new Promise(() => {}))).rejects.toThrow("no answer in 0.005 s");
    expect(await answersIn(1_000, Promise.resolve("here"))).toBe("here");
  });
});
