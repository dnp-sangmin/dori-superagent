import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
  // Every request is written down, so a refused command can be shown to have made none.
  writeFileSync(
    join(state.dir, "slack.ts"),
    `import { appendFileSync } from "node:fs";
    globalThis.fetch = (async (url) => {
      const method = String(url).split("/").pop();
      appendFileSync(${JSON.stringify(join(state.dir, "calls"))}, method + "\\n");
      return Response.json({ ok: true, user_id: "U_DORI", channel: "C1", ts: "9.1", messages: [] });
    });`,
  );
});
afterEach(() => state.done());

const calls = (): string[] => {
  const file = join(state.dir, "calls");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

const machine = (name: "old" | "next", answerRight: unknown = "required") => {
  const home = join(state.dir, name);
  const config = join(state.dir, `${name}.json`);
  writeFileSync(config, JSON.stringify({ answerRight, stateDir: home }));
  return async (...args: string[]) => {
    const cli = join(import.meta.dir, "../src/cli.ts");
    const proc = Bun.spawn([process.execPath, "--preload", join(state.dir, "slack.ts"), cli, ...args], {
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        DORI_CONFIG: config,
        DORI_SLACK_TOKEN: "xoxb-fake",
        DORI_MACHINE_ID: (name === "old" ? "a" : "b").repeat(32),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, said: (out + err).trim() };
  };
};
const post = ["send", "slack", "--to", "C1", "--text", "hello"];

test("a machine without the right sends nothing and reads nothing, by the real commands", async () => {
  const next = machine("next");
  const sent = await next(...post);
  expect([sent.code, sent.said.split("\n")]).toEqual([
    1,
    [expect.stringContaining("NO_ANSWER_RIGHT nothing was sent")],
  ]);
  expect(calls()).toEqual([]);
  const read = await next("inbound", "slack");
  expect(read.said).toContain("INBOUND_WAITING slack");
  expect(calls()).toEqual(["auth.test"]);
});

test("a draft that is refused stays a draft", async () => {
  const [old, next] = [machine("old"), machine("next")];
  const target = ["slack", "--to", "C1"];
  const change = JSON.stringify([{ key: "k", base: 0, note: "n" }]);
  const staged = await next("memory", "stage", ...target, "--text", "hello", "--changes", change);
  const id = /"id":"([^"]+)"/.exec(staged.said)?.[1] ?? `none in ${staged.said}`;
  expect((await next(...post, "--draft", id)).said).toContain("NO_ANSWER_RIGHT");
  expect((await next("memory", "status", ...target, "--draft", id)).said).toContain("staged");
  expect((await old("right")).said).toContain("only waits");
});

test("the right goes from one machine to the other through the file", async () => {
  const [old, next] = [machine("old"), machine("next")];
  await old("right", "take", "--alone");
  expect((await old(...post)).code).toBe(0);
  const name = /machine=(\S+)/.exec((await next("right")).said)?.[1] ?? "";
  expect((await old("right", "give", "my-server", "--lead-idle")).said).toContain("not a machine name");
  expect((await old("right", "give", name)).said).toContain("no leadPane");
  expect((await old("right", "give", name, "--lead-idle", "--wait", "Infinity")).said).toContain("must be a number");
  const given = await old("right", "give", name, "--lead-idle");
  const file = /(\S+\.json)/.exec(given.said)?.[1] ?? "";
  expect((await old(...post)).said).toContain(`it went to ${name}`);
  expect(await next("right", "take", file)).toEqual({ code: 0, said: "TAKEN this machine answers" });
  expect((await next(...post)).code).toBe(0);
  expect(calls().filter((method) => method === "chat.postMessage")).toHaveLength(2);
});

test("a setting that is not understood stops the command, it does not switch the check off", async () => {
  const result = await machine("old", true)(...post);
  expect([result.code, calls()]).toEqual([1, []]);
  expect(result.said).toContain("invalid answerRight");
});
