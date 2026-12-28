import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { captureIo } from "./inbox-setup.ts";
import { hc, idIn, running, setup } from "./up-resume-setup.ts";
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
    expect(sent()).toEqual(first);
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
    const { w, resume } = setup("herdr", async () => {
      if (++looks === 5) for (const [id, pane] of kept) w.panes.set(id, { ...pane, foreground: [running] });
    });
    await resume("/w");
    const kept = [...w.panes];
    w.panes.clear();
    looks = 0;
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead w1:p2",
      "KEPT duty w1:p3",
      "KEPT duty-loop w1:p4",
      "KEPT hourly-loop w1:p5",
    ]);
  });

  test("a terminal that is there but does not show the role is named, not touched, and the exit code says so", async () => {
    const { w, d, resume } = setup("herdr");
    await resume("/w");
    for (const p of w.panes.values()) Object.assign(p, { ran: [], foreground: [running] });
    w.panes.get("w1:p2")!.foreground = [{ name: "omo", argv: ["/opt/omo", "--session", "/s/a.jsonl"] }];
    w.panes.get("w1:p4")!.foreground = "-bash";
    const { code, out } = await captureIo(async () =>
      printRoles(d, await upResume(d, undefined, { sleep: async () => {} })) ? 0 : 1,
    );
    expect(code).toBe(1);
    expect(out).toContain("LEFT lead w1:p2: its terminal does not show the role; close it and run this again");
    expect(out).toContain("KEPT duty w1:p3");
    expect(out).toContain("LEFT duty-loop w1:p4: ");
    expect([...w.panes.values()].flatMap((p) => p.ran)).toEqual([]);
    expect(w.panes.size).toBe(4);
  });
});
