import { describe, expect, test } from "bun:test";
import { main } from "../src/cli.ts";
import { href } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { idIn, running, setup } from "./up-resume-setup.ts";
import { runs } from "../src/up-look.ts";
import { upResume } from "../src/up-resume.ts";

const opts = { sleep: async () => {}, isDirectory: () => true };

describe("dori up --resume, in doubt", () => {
  test("herdr counts from the start again: a role that gets its old address back is up, with what waited for it", async () => {
    const { w, d, resume, sent, reboot } = setup("herdr");
    await resume("/w");
    const id = idIn(sent()[0]);
    w.calls.length = 0;
    d.store.enqueue(href("w1:p2"), { at: 1, from: "x", text: "waited" });
    reboot();
    w.next = 1;
    expect((await resume()).slice(0, 4)).toEqual([
      "RESUMED lead w1:p2",
      "RESUMED duty w1:p3",
      "RESUMED duty-loop w1:p4",
      "RESUMED hourly-loop w1:p5",
    ]);
    expect(idIn(sent()[0])).toBe(id);
    expect(d.store.queued(href("w1:p2")).map((m) => m.text)).toEqual(["waited"]);
  });

  test("a role does not take the address another role still has on record", async () => {
    const { w, d, resume, reboot } = setup("herdr");
    await resume("/w");
    reboot();
    w.next = 1;
    w.calls.length = 0;
    let looks = 0;
    const done = await upResume(d, undefined, { ...opts, isDirectory: () => ++looks > 1 });
    expect(done.map(({ did }) => did).slice(0, 2)).toEqual(["failed", "failed"]);
    expect(done[1]?.why).toContain("the address that the lead has on record");
    // The pane was empty when it was closed.
    const verbs = w.calls.filter(({ argv }) => argv.includes("w1:p2")).map(({ argv }) => argv[1]);
    expect(verbs).toContain("close");
    expect(verbs).not.toContain("run");
  });

  test("a session herdr put back beside the role is said, not kept", async () => {
    const { w, d, resume, sent } = setup("herdr");
    await resume("/w");
    const id = idIn(sent()[0]);
    for (const p of w.panes.values()) p.foreground = [running];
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
    // One look after the other; the last one stays. "" cannot be read.
    const ran = (...names: string[]) => {
      const probe = async () => {
        const name = (names.length > 1 ? names.shift() : names[0]) ?? "";
        return { status: "idle" as const, shellInFront: false, foreground: name ? [{ name, argv: [name] }] : [] };
      };
      return runs(
        { probe },
        href("w1:p2"),
        (argv) => argv[0] === "omo",
        async () => {},
      );
    };
    expect(await ran("omo", "omo", "zsh")).toBe("ended");
    expect(await ran("zsh", "omo")).toBe("runs");
    expect(await ran("zsh")).toBe("ended");
    expect(await ran("omo", "", "", "omo")).toBe("runs");
    expect(await ran("")).toBe("runs");
    const gone = async () => ({ status: "gone" as const, shellInFront: true });
    expect(
      await runs(
        { probe: gone },
        href("w1:p2"),
        () => false,
        async () => {},
      ),
    ).toBe("gone");
    // A script that omo starts stands in front with it.
    const both = [
      ["omo", "-x"],
      ["bash", "/x/hook.sh"],
    ].map((argv) => ({ name: argv[0] ?? "", argv }));
    const probe = async () => ({ status: "idle" as const, shellInFront: true, foreground: both });
    expect(
      await runs(
        { probe },
        href("w1:p2"),
        (argv) => argv[1] === "-x",
        async () => {},
      ),
    ).toBe("runs");
  });

  test("on hc nothing is opened, and it is said", async () => {
    const { w, d } = setup("hc");
    const done = await upResume(d, "/w", opts);
    expect(done.map(({ did }) => did)).toEqual(Array(4).fill("left"));
    expect(done[0]?.why).toBe("it lives in hc; --resume opens herdr roles only, so far");
    expect(w.hc.calls).toEqual([]);
  });
});
