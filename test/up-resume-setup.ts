import { printRoles, upResume } from "../src/up-resume.ts";
import type { SessionRef, TerminalKind } from "../src/runtime/types.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

export const setup = (runtime: TerminalKind, alive: (pid: number) => boolean = () => false, sleep = async () => {}) => {
  const w = new World();
  const d = w.deps({ runtime });
  const resume = async (cwd?: string) => {
    const { out } = await captureIo(async () => {
      printRoles(d, await upResume(d, cwd, { sleep, alive, isDirectory: (path) => path !== "/gone" }));
      return 0;
    });
    return out.split("\n").map((line) => line.split(" ").slice(0, 3).join(" "));
  };
  const sent = () => w.hc.calls.filter((c) => c[0] === "send").map((c) => String(c.at(-1)));
  /** What a reboot leaves on hc: every terminal finished. */
  const reboot = () => {
    for (const t of w.hc.terminals.values()) t.state = "finished";
    w.hc.calls.length = 0;
  };
  return { w, d, resume, sent, reboot };
};
export const idIn = (command: string | undefined): string | undefined =>
  /--session-id '([0-9a-f-]{36})'/.exec(command ?? "")?.[1];
export const hc = (id: string): SessionRef => ({ runtime: "hc", id });
/** What stands in front of a terminal that runs a role: every role's command line at once. */
export const running = { name: "omo", argv: ["omo", "--append-system-prompt", "duty", "--interval", "loop"], pid: 7 };
