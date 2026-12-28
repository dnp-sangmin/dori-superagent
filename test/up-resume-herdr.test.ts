import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { captureIo } from "./inbox-setup.ts";
import { running, setup } from "./up-resume-setup.ts";

describe("dori up --resume while herdr comes back", () => {
  test("just after a boot herdr cannot name the process, then shows a shell, then the agent it reopened", async () => {
    const boot: (() => void)[] = [];
    const { w, d, resume } = setup("herdr", undefined, async () => boot.shift()?.());
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    const lead = w.panes.get("w1:p2")!;
    for (const id of ["w1:p3", "w1:p4", "w1:p5"]) w.panes.get(id)!.foreground = [running];
    w.processInfoFails = true;
    boot.push(
      () => {
        w.processInfoFails = false;
        lead.foreground = "-bash";
      },
      () => (lead.foreground = [{ name: "node", argv: ["node", "/opt/omo", "--session", "x"] }]),
      () => {
        lead.status = "idle";
        lead.foreground = [
          { name: "omo", argv: ["omo", "--session", "/s/x_01a2bafd-e4fd-7851-91c8-d659477d2eef.jsonl"] },
        ];
      },
    );
    w.calls.length = 0;
    expect((await resume()).slice(0, 2)).toEqual(["RESUMED lead w1:p6", "KEPT duty w1:p3"]);
    expect(w.calls.filter((c) => c.argv[1] === "run").map((c) => c.argv[2])).toEqual(["w1:p6"]);
  });

  test("herdr answers before it has its panes back: a role is not opened beside the one that comes back", async () => {
    const boot: (() => void)[] = [];
    const { w, d, resume } = setup("herdr", undefined, async () => boot.shift()?.());
    await resume("/w");
    const panes = new Map(w.panes);
    for (const p of panes.values()) p.foreground = [running];
    w.panes.clear();
    boot.push(
      () => {},
      () => panes.forEach((p, id) => w.panes.set(id, p)),
    );
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead w1:p2",
      "KEPT duty w1:p3",
      "KEPT duty-loop w1:p4",
      "KEPT hourly-loop w1:p5",
    ]);
    // Later than that, the process table still says so.
    const { id } = JSON.parse(readFileSync(join(d.store.root, "up.json"), "utf8")).sessions.lead;
    w.panes.delete("w1:p2");
    w.commands = `/x/omo --session /s/2026_${id}.jsonl\n`;
    expect((await resume())[0]).toBe("FAILED lead w1:p2:");
    // herdr reopened it in a pane the role had left before: that agent makes room, and the role is back in its session.
    const stale = w.addPane("w0:p9", "idle");
    stale.foreground = [{ name: "omo", argv: ["omo", "--session", `/s/2026_${id}.jsonl`] }];
    w.calls.length = 0;
    expect((await resume())[0]).toMatch(/^RESUMED lead w/);
    expect(w.calls.filter((c) => c.argv[1] === "close").map((c) => c.argv[2])).toEqual(["w0:p9"]);
    w.panes.delete(d.store.roles().lead?.id ?? "");
    w.commands = "";
    expect((await resume())[0]).toMatch(/^RESUMED lead /);
  });

  test("a loop whose shell still reads its startup files just after a boot is started once the prompt is there", async () => {
    const boot: (() => void)[] = [];
    const { w, resume } = setup("herdr", undefined, async () => boot.shift()?.());
    await resume("/w");
    for (const p of w.panes.values()) p.foreground = [running];
    const loop = w.panes.get("w1:p4")!;
    loop.status = "shell";
    loop.ran = [];
    loop.foreground = [
      { name: "bash", argv: ["bash"] },
      { name: "git", argv: ["git", "status"] },
    ];
    boot.push(() => (loop.foreground = [{ name: "bash", argv: ["bash"] }]));
    expect((await resume()).slice(0, 4)).toEqual([
      "KEPT lead w1:p2",
      "KEPT duty w1:p3",
      "RESUMED duty-loop w1:p4",
      "KEPT hourly-loop w1:p5",
    ]);
    expect(loop.ran).toHaveLength(1);
  });
});
