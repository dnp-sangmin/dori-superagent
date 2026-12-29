import { printRoles, upResume } from "../src/up-resume.ts";
import type { TerminalKind } from "../src/runtime/types.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";

export const setup = (runtime: TerminalKind = "herdr", sleep = async () => {}) => {
  const w = new World();
  const d = w.deps({ runtime });
  const resume = async (cwd?: string) => {
    const { out } = await captureIo(async () => {
      printRoles(d, await upResume(d, cwd, { sleep, isDirectory: (path) => path !== "/gone" }));
      return 0;
    });
    return out.split("\n").map((line) => line.split(" ").slice(0, 3).join(" "));
  };
  const sent = () =>
    w.calls.flatMap(({ argv }) => (argv[0] === "pane" && argv[1] === "run" ? [String(argv.at(-1))] : []));
  /** After a reboot herdr is there without its panes. */
  const reboot = () => {
    w.panes.clear();
    w.calls.length = 0;
  };
  return { w, d, resume, sent, reboot };
};
export const idIn = (command: string | undefined): string | undefined =>
  /--session-id '([0-9a-f-]{36})'/.exec(command ?? "")?.[1];
/** What stands in front of a terminal that runs a role: every role's command line at once. */
export const running = { name: "omo", argv: ["omo", "--append-system-prompt", "duty", "--interval", "loop"], pid: 7 };
/**
 * herdr after its server restarted: the lead's pane holds omo with the path of a session file, the duty loop's a shell.
 * `session`: another session than the lead's own.
 */
export const herdrRestarted = async (session?: string, dir = "/s") => {
  const { w, d, resume } = setup("herdr");
  await resume("/w");
  const id = idIn(w.panes.get("w1:p2")?.ran[0]) ?? "";
  for (const pane of w.panes.values()) Object.assign(pane, { ran: [], foreground: [running] });
  const argv = ["/opt/omo", "--session", `${dir}/2026-01-01T00-00-00-000Z_${session ?? id}.jsonl`];
  Object.assign(w.panes.get("w1:p2") ?? {}, { foreground: [{ name: "omo", argv, pid: 101 }] });
  Object.assign(w.panes.get("w1:p4") ?? {}, { foreground: "-bash" });
  let more = "";
  Object.defineProperty(w, "commands", { get: () => (w.panes.has("w1:p2") ? `${argv.join(" ")}\n${more}` : more) });
  return {
    w,
    d,
    id,
    reopened: ["w1:p2", "w1:p4"],
    setStatus: (status: string) => void Object.assign(w.panes.get("w1:p2") ?? {}, { status }),
    alsoRuns: (line: string) => void (more = line),
  };
};
