import { expect, test } from "bun:test";

import type { Runner } from "../src/run.ts";
import { workPrefix } from "../src/work-slice.ts";

const setup = (answer: (call: string) => { code: number; out?: string }) => {
  const calls: string[] = [];
  const said: string[] = [];
  const run: Runner = async (argv) => {
    calls.push(argv.join(" "));
    return { out: "", err: "no bus", ...answer(argv.join(" ")) };
  };
  return { calls, said, prefix: (cgroup: string) => workPrefix(run, cgroup, (line) => said.push(line)) };
};
const lead = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/herdr.server.service";

test("a command beside the lanes runs under one shared limit, and goes before the lead does", async () => {
  const { calls, said, prefix } = setup((call) => ({ code: 0, out: call.includes("choom") ? "/usr/bin/choom" : "" }));
  const argv = (await prefix(lead)).join(" ");
  expect(argv).toStartWith("systemd-run --user --scope");
  expect(argv).toContain(" --slice=dori-work.slice ");
  expect(argv).toEndWith(" -- choom -n 500 --");
  expect(calls.at(-1)).toBe("systemctl --user set-property dori-work.slice MemoryMax=10%");
  expect(said).toEqual([]);
});

test("in a lane it stays under the lane's own limit", async () => {
  const { calls, prefix } = setup(() => ({ code: 0 }));
  expect(await prefix("0::/user@1000.service/dori.slice/dori-lanes.slice/dori-lanes-6b.slice/run-1.scope")).toEqual([]);
  expect(calls).toEqual([]);
});

test("without systemd it runs and says so; a limit systemd refuses stops it", async () => {
  const none = setup(() => ({ code: 127 }));
  expect(await none.prefix(lead)).toEqual([]);
  expect(none.said).toEqual(["LANE_SCOPE_WARNING systemd user scopes unavailable; running without a limit"]);
  const refused = setup((call) => ({ code: call.startsWith("systemctl") ? 1 : 0 }));
  await expect(refused.prefix(lead)).rejects.toThrow("cannot limit dori-work.slice: no bus");
});
