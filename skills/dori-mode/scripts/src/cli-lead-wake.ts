import { writeSync } from "node:fs";
import { basename, join } from "node:path";
import type { Command } from "./cli-context.ts";
import { servicesDown } from "./cli-service.ts";
import { LeadWake, serviceNews } from "./lead-wake.ts";
import { oneLine } from "./one-line.ts";
import { run } from "./run.ts";

const SHELL = /^-?(?:sh|ash|bash|dash|zsh|ksh|fish|busybox)$/;

/**
 * The lead: the nearest process above this one that is not a shell. The parent alone is not enough. A monitor runs
 * `sh -c 'dori lead-wake | grep ...'`, and that shell and its pipe outlive the lead.
 */
async function leadPid(): Promise<number> {
  const table = new Map(
    (await run(["ps", "-A", "-o", "pid=,ppid=,comm="])).out.split("\n").map((line) => {
      const [pid, parent, ...name] = line.trim().split(/\s+/);
      return [Number(pid), { parent: Number(parent), name: basename(name.join(" ")) }] as const;
    }),
  );
  let pid = process.ppid;
  while (SHELL.test(table.get(pid)?.name ?? "")) pid = table.get(pid)?.parent ?? 1;
  return pid;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** console.log says nothing when the reader of a pipe is gone; this throws, and the lines stay unread. */
function print(line: string): void {
  const bytes = Buffer.from(`${oneLine(line)}\n`);
  for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at);
}

const CHECK_SERVICES_EVERY = 60;

export const leadWake: Command = async ({ config }) => {
  const lead = await leadPid();
  const wake = new LeadWake(join(config.stateDir, "wake"));
  print("LEAD_WAKE_READY");
  const news = serviceNews();
  let check: Promise<void> | undefined;
  for (let i = 1; alive(lead); i++) {
    const lines = wake.look();
    if (lines === undefined) {
      print("LEAD_WAKE_REPLACED: a newer dori lead-wake reads for this lead");
      break;
    }
    for (const line of lines) print(line);
    // A watcher that is down looks like a quiet one. Beside the loop: a slow supervisor holds no message up.
    if (i % CHECK_SERVICES_EVERY === 0 && check === undefined)
      check = servicesDown().then((down) => {
        const line = news(down);
        if (line !== undefined) print(line);
        check = undefined;
      });
    await Bun.sleep(1_000);
  }
  // Not a return: a service check still under way would keep the process, and print after its end was said.
  process.exit(0);
};
