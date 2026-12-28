import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// One table for every way a thread can stand when the right moves: what a person wrote must be printed, and once the
// setting is on and one poll is over, never again, neither here nor on the next machine.
const state = withState();
afterAll(() => state.done());

/** Who opened the thread, and what Dori does between the person's first reply and the first poll. */
const THREADS = {
  "ours, answered": { root: "U_DORI", steps: ["X", "poll", "post"] },
  "ours, not answered": { root: "U_DORI", steps: ["X", "poll"] },
  "theirs, only seen": { root: "U_OWNER", steps: ["X", "poll"] },
  "theirs, first answered after it was seen": { root: "U_OWNER", steps: ["X", "poll", "post"] },
  "theirs, X came just before our first post": { root: "U_OWNER", steps: ["X", "post", "poll"] },
  "theirs, W and our first post came during a poll": { root: "U_OWNER", steps: ["X", "poll with W and post"] },
} as const;
/** The threads view: a bot token has none; Slack may list a reply until it is read there, or for much longer. */
const VIEWS = ["none", "until printed", "for ever"] as const;
const SETTINGS = ["before", "late"] as const;

type Msg = { readonly ts: string; readonly thread_ts: string; readonly user: string; readonly text: string };
const cases = Object.keys(THREADS).flatMap((thread) =>
  VIEWS.flatMap((view) => SETTINGS.map((setting) => [thread as keyof typeof THREADS, view, setting] as const)),
);

test.each(cases)("%s; view lists replies: %s; setting: %s", async (thread, view, setting) => {
  const { root, steps } = THREADS[thread];
  const said: Msg[] = [];
  const listed = new Set<string>();
  let clock = 10;
  const rootTs = `${clock}.1`;
  const say = (user: string, text: string) => said.push({ ts: `${++clock}.1`, thread_ts: rootTs, user, text });
  const during: string[] = [];
  const http: Http = async ({ url, body }) => {
    const method = url.split("/").at(-1);
    const json = (b: object) => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, ...b }) });
    if (method === "conversations.replies") {
      const oldest = Number(new URLSearchParams(String(body)).get("oldest"));
      return json({ messages: said.filter((m) => Number(m.ts) > oldest) });
    }
    if (method !== "subscriptions.thread.getView") return json({});
    const answer = threadsView(said);
    for (const step of during.splice(0)) await run(step);
    return answer;
  };
  const threadsView = (replies: readonly Msg[]) => {
    const json = (b: object) => ({ status: 200, headers: {}, body: JSON.stringify(b) });
    if (view === "none") return json({ ok: false, error: "not_allowed_token_type" });
    const unread = replies.filter((m) => m.user !== "U_DORI" && !(view === "until printed" && listed.has(m.ts)));
    return json({ ok: true, threads: [{ root_msg: { channel: "C1", ts: rootTs }, unread_replies: unread }] });
  };
  const slack = new Slack(http, fakeClock(0), { token: "t" }, "https://slack.test/api");
  const file = join(state.dir, `${[thread, view, setting].join("-").replaceAll(/\W/g, "_")}.json`);
  let ledger = new ThreadLedger(file);
  if (root === "U_DORI") await ledger.record("C1", rootTs, rootTs);
  let viewOnce = setting === "before";
  const poll = async () => {
    const got = await pollSlackInbound(slack, ledger, { selfUserId: "U_DORI", viewOnce });
    for (const m of got) listed.add(m.ts);
    return got.map((m) => m.text);
  };
  const run = async (step: string): Promise<(string | undefined)[]> => {
    if (step.startsWith("poll")) {
      during.push(...(step.match(/W|post/g) ?? []));
      return poll();
    }
    say(step === "post" ? "U_DORI" : "U_OWNER", step);
    if (step === "post") await ledger.record("C1", rootTs, said.at(-1)?.ts ?? "");
    return [];
  };
  const printed: (string | undefined)[] = [];
  for (const step of [...steps, "Y"]) printed.push(...(await run(step)));
  if (setting === "late") {
    printed.push(...(await poll()));
    viewOnce = true;
  }
  printed.push(...(await poll()));

  // A bot token cannot see what came before its own first post, nor a thread that it only could have viewed.
  const blind = view === "none" && root === "U_OWNER";
  const all = steps.join(" ");
  const wrote = all.includes("post");
  const expected = blind ? (wrote ? ["Y"] : []) : [...(all.includes("W") ? ["W"] : []), "X", "Y"];
  expect([...new Set(printed)].toSorted()).toEqual(expected);
  if (setting === "before") expect(printed.toSorted()).toEqual(expected);

  expect(await poll()).toEqual([]);
  if (existsSync(file)) copyFileSync(file, `${file}.next`);
  ledger = new ThreadLedger(`${file}.next`);
  expect(await poll()).toEqual([]);
  say("U_OWNER", "Z");
  expect([await poll(), await poll()]).toEqual([blind && !wrote ? [] : ["Z"], []]);
});
