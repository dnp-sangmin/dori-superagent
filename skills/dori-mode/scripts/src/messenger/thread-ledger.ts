import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

import { takeLock } from "../../../../../src/inbox-lock.ts";

export const tsAfter = (a: string, b: string): boolean => Number(a) > Number(b);

export type LedgerThread = { readonly channel: string; readonly rootTs: string; readonly seenTs: string };

const LOCK_POLL_MS = 5;
const LOCK_WAIT_MS = 2_000;
/** A write takes milliseconds, so an unreadable lock this old was left behind. */
const LOCK_STALE_MS = 10_000;

export class ThreadLedger {
  private threads = new Map<string, LedgerThread>();

  constructor(private readonly file: string) {}

  private key(channel: string, rootTs: string): string {
    return `${channel}:${rootTs}`;
  }

  /**
   * What the file holds now, merged in. Every `dori send` is its own process writing this same file, so a watch that
   * read it once never hears a thread opened after it started; whichever side read further through a thread keeps its
   * place.
   */
  private async load(): Promise<void> {
    let disk: LedgerThread[];
    try {
      disk = JSON.parse(await Bun.file(this.file).text()) as LedgerThread[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const t of disk) {
      const k = this.key(t.channel, t.rootTs);
      const mine = this.threads.get(k);
      if (!mine || tsAfter(t.seenTs, mine.seenTs)) this.threads.set(k, t);
    }
  }

  /**
   * One writer at a time from the read to the rename, or a thread another process records in between is lost. A writer
   * that cannot get the lock in LOCK_WAIT_MS goes on without it: the message is already posted, and an error here would
   * make the sender post it again.
   */
  private async exclusively(change: () => Promise<void>): Promise<void> {
    mkdirSync(dirname(this.file), { recursive: true });
    const take = () => takeLock(`${this.file}.lock`, Date.now(), LOCK_STALE_MS);
    const end = performance.now() + LOCK_WAIT_MS;
    let release = take();
    while (!release && performance.now() < end) {
      await Bun.sleep(LOCK_POLL_MS);
      release = take();
    }
    try {
      await this.load();
      await change();
    } finally {
      release?.();
    }
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await Bun.write(tmp, JSON.stringify([...this.threads.values()], null, 1));
    renameSync(tmp, this.file);
  }

  async record(channel: string, rootTs: string, postedTs: string): Promise<void> {
    await this.exclusively(async () => {
      const k = this.key(channel, rootTs);
      const prev = this.threads.get(k);
      const seenTs = prev && tsAfter(prev.seenTs, postedTs) ? prev.seenTs : postedTs;
      this.threads.set(k, { channel, rootTs, seenTs });
      await this.save();
    });
  }

  async markSeen(channel: string, rootTs: string, ts: string): Promise<void> {
    await this.exclusively(async () => {
      const prev = this.threads.get(this.key(channel, rootTs));
      if (!prev || !tsAfter(ts, prev.seenTs)) return;
      this.threads.set(this.key(channel, rootTs), { ...prev, seenTs: ts });
      await this.save();
    });
  }

  async list(): Promise<LedgerThread[]> {
    await this.load();
    return [...this.threads.values()];
  }
}
