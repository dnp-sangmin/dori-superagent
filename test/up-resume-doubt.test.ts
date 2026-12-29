import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { captureIo } from "./inbox-setup.ts";
import { hc, idIn, running, setup } from "./up-resume-setup.ts";
import { runs } from "../src/up-look.ts";
import { upResume } from "../src/up-resume.ts";

const opts = { sleep: async () => {}, isDirectory: () => true };

describe("dori up --resume, in doubt", () => {
  test("hc counts from t1 again: a role that gets its old address back is up, with what waited for it", async () => {
    const { w, d, resume, sent } = setup("hc");
    await resume("/w");
    const id = idIn(sent()[0]);
    w.hc.calls.length = 0;
    d.store.enqueue(hc("t1"), { at: 1, from: "x", text: "waited" });
    w.hc.restart();
    expect((await resume()).slice(0, 4)).toEqual([
      "RESUMED lead hc:t1",
      "RESUMED duty hc:t2",
      "RESUMED duty-loop hc:t3",
      "RESUMED hourly-loop hc:t4",
    ]);
    expect(idIn(sent()[0])).toBe(id);
    expect(d.store.queued(hc("t1")).map((m) => m.text)).toEqual(["waited"]);
  });

  test("a role does not take the address another role still has on record", async () => {
    const { w, d, resume } = setup("hc");
    await resume("/w");
    w.hc.restart();
    let looks = 0;
    const done = await upResume(d, undefined, { ...opts, isDirectory: () => ++looks > 1 });
    expect(done.map(({ did }) => did).slice(0, 2)).toEqual(["failed", "failed"]);
    expect(done[1]?.why).toContain("the address that the lead has on record");
  });

  test("a session herdr put back beside the role is said, not kept", async () => {
    const { w, d, resume, sent } = setup("hc");
    await resume("/w");
    const id = idIn(sent()[0]);
    for (const t of w.hc.terminals.values()) t.foreground = running;
    w.commands = `/opt/omo --session /my work/2026-01-01T00-00-00-000Z_${id}.jsonl`;
    const [lead] = await upResume(d, undefined, opts);
    expect(lead).toMatchObject({ did: "failed", why: expect.stringContaining("in another pane as well") });
  });

  test("an id whose first start failed is a new conversation when it comes up", async () => {
    const { w, d, resume } = setup("herdr");
    await captureIo(() => main(["up", "--cwd", d.store.root], d));
    w.panes.clear();
    w.stuck = true;
    expect((await resume())[0]).toStartWith("FAILED lead");
    w.stuck = false;
    expect((await resume())[0]).toStartWith("NEW-CONVERSATION lead");
  });

  test("a command that is in front for a moment and ends does not run", async () => {
    const front = (name: string) => [{ name, argv: [name] }];
    const probes = (...names: string[]) => ({
      probe: async () => ({
        status: "idle" as const,
        shellInFront: false,
        foreground: front(names.length > 1 ? (names.shift() ?? "") : (names[0] ?? "")),
      }),
    });
    expect(await runs(probes("omo", "omo", "zsh"), hc("t1"), async () => {})).toBe(false);
    expect(await runs(probes("zsh", "omo"), hc("t1"), async () => {})).toBe(true);
  });
});
