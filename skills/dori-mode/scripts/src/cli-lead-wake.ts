import { join } from "node:path";
import type { Command } from "./cli-context.ts";
import { LeadWake } from "./lead-wake.ts";

export const leadWake: Command = async ({ config }) => {
  const parent = process.ppid;
  const wake = new LeadWake(join(config.stateDir, "wake"));
  console.log("LEAD_WAKE_READY");
  // Without the parent nobody gets the lines, and they have to stay unread for the next lead.
  while (process.ppid === parent) {
    const lines = wake.look();
    if (lines === undefined) return console.log("LEAD_WAKE_REPLACED: a newer dori lead-wake reads for this lead");
    for (const line of lines) console.log(line);
    await Bun.sleep(1_000);
  }
};
