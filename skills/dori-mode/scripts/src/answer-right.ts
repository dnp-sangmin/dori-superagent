import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Flock, loadFlock } from "./heavy-lock.ts";
import { MessengerError } from "./messenger/http.ts";
import type { LedgerThread } from "./messenger/thread-ledger.ts";
import type { Clock } from "./run.ts";

/** What this machine knows about who may answer. `to` is the machine the right was last given to. */
type State = {
  readonly holder: string | null;
  readonly epoch: number;
  readonly to?: string;
  /** Reading has stopped for a hand-over until this time; after it, reading goes on by itself. */
  readonly closingUntil?: number;
};

/** What one machine hands the next: the right itself, and how far every followed thread was read. */
export type Handover = { readonly to: string; readonly epoch: number; readonly threads: readonly LedgerThread[] };

export class AnswerRightError extends MessengerError {
  constructor(message: string) {
    super(message, 0);
  }
}

const POLL_MS = 50;
/** Nobody holds a lock alone for longer than a few file writes, so a longer wait means that the lock does not work here. */
const SHORT_WAIT = 200;
const LOCK_SH = 1,
  LOCK_EX = 2,
  LOCK_NB = 4;

const flush = (path: string): void => {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** A name for this machine that a copied home folder does not carry along. */
export const machineName = (id: string): string => {
  if (!/^[0-9a-f-]{32,36}$/i.test(id.trim()))
    throw new AnswerRightError(
      "this machine has no id of its own, so it cannot hold the answer right: set DORI_MACHINE_ID to 32 random hex digits that no other machine has",
    );
  return createHash("sha256").update(id.trim().toLowerCase()).digest("hex").slice(0, 12);
};

/**
 * Two machines that run the same Dori must never both answer. One of them holds the right to write; the other only
 * waits. The right moves by hand: it leaves one machine before the other gets it, so a hand-over cut off anywhere
 * leaves nobody answering, never two. Nothing expires into a second holder: a machine that lost only its network is
 * still running.
 */
export class AnswerRight {
  constructor(
    private readonly stateDir: string,
    readonly machine: string,
    private readonly clock: Clock,
    private readonly flock: Flock = loadFlock(),
  ) {}

  /** An unreadable file throws, which refuses the write that asked. */
  state(): State {
    let text: string;
    try {
      text = readFileSync(join(this.stateDir, "answer-right.json"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { holder: null, epoch: 0 };
      throw e;
    }
    return JSON.parse(text) as State;
  }

  holds(): boolean {
    return this.state().holder === this.machine;
  }

  /**
   * The only way the record changes: `next` sees what is there now, and throws when that is not what it expects. A
   * command that waited must not write back what was true before.
   */
  private async update(next: (now: State) => State): Promise<State> {
    const change = () => {
      const state = next(this.state());
      this.replace("answer-right.json", state);
      return state;
    };
    return this.locked("state", LOCK_EX, change, SHORT_WAIT);
  }

  /** On the disk before it returns: a right given away must not come back with the power. */
  private replace(name: string, value: unknown): void {
    mkdirSync(this.stateDir, { recursive: true });
    const path = join(this.stateDir, name);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    flush(tmp);
    renameSync(tmp, path);
    flush(this.stateDir);
  }

  /**
   * Reads and writes share their lock; a hand-over takes it alone. The kernel drops it with its process, so a killed
   * holder never keeps it.
   */
  private async locked<T>(what: string, mode: number, section: () => T | Promise<T>, tries = Infinity): Promise<T> {
    mkdirSync(this.stateDir, { recursive: true });
    const fd = openSync(join(this.stateDir, `answer-right.${what}.lock`), "a");
    try {
      for (let left = tries; this.flock(fd, mode | LOCK_NB) !== 0; left--) {
        if (left <= 1)
          throw new AnswerRightError(`the ${what} lock of the answer right in ${this.stateDir} is not free`);
        await this.clock.sleep(POLL_MS);
      }
      return await section();
    } finally {
      closeSync(fd);
    }
  }

  private require(): void {
    const { holder, to } = this.state();
    if (holder === this.machine) return;
    const where = to ? `it went to ${to}` : "it was never given here";
    throw new AnswerRightError(
      `NO_ANSWER_RIGHT nothing was sent: this machine (${this.machine}) may not answer; ${where}`,
    );
  }

  /** Runs one write to the messenger, or refuses it. A hand-over waits until every write that got in here is over. */
  async write<T>(send: () => Promise<T>): Promise<T> {
    const guarded = () => {
      this.require();
      return send();
    };
    return this.locked("write", LOCK_SH, guarded, SHORT_WAIT);
  }

  /** Runs one poll of the inbox. In the other two states nothing is read or marked. */
  async read(poll: () => Promise<void>): Promise<"read" | "waiting" | "handing over"> {
    const guarded = async () => {
      const { holder, closingUntil = 0 } = this.state();
      if (holder !== this.machine) return "waiting";
      if (this.clock.now() < closingUntil) return "handing over";
      await poll();
      return "read";
    };
    return this.locked("read", LOCK_SH, guarded, SHORT_WAIT);
  }

  /**
   * Gives the right away. Reading stops first, then the lead finishes what it has read (`settled`), then writing stops,
   * and only then is there something to hand over. Called again after a cut-off, it goes on where it was. `settled`
   * takes its own time between two looks.
   */
  async give(to: string, settled: () => Promise<boolean>, waitMs: number): Promise<Handover> {
    if (to === this.machine) throw new AnswerRightError("the right cannot be given to this same machine");
    return this.locked("give", LOCK_EX, () => this.giveAlone(to, settled, waitMs), 1);
  }

  private async giveAlone(to: string, settled: () => Promise<boolean>, waitMs: number): Promise<Handover> {
    const now = this.state();
    if (now.holder === null && now.to === undefined) throw new AnswerRightError("this machine never held the right");
    if (now.holder === null && now.to !== to)
      throw new AnswerRightError(`the right already went to ${now.to}; only that machine can give it on`);
    if (now.holder !== null && now.holder !== this.machine)
      throw new AnswerRightError("this machine does not hold the right");
    if (now.holder === this.machine) await this.stopAnswering(now, to, settled, waitMs);
    // Every post that was under way is over once this lock is free.
    return this.locked("write", LOCK_EX, () => ({ to, epoch: this.state().epoch, threads: this.threads() }));
  }

  private async stopAnswering(from: State, to: string, settled: () => Promise<boolean>, waitMs: number): Promise<void> {
    let mine = from;
    const change = async (next: State) => {
      mine = await this.update((now) => {
        if (JSON.stringify(now) !== JSON.stringify(mine))
          throw new AnswerRightError("the right was changed by another command meanwhile; this one wrote nothing");
        return next;
      });
    };
    const held = { holder: this.machine, epoch: from.epoch };
    const pause = () => change({ ...held, closingUntil: this.clock.now() + waitMs + 60_000 });
    await pause();
    await this.locked("read", LOCK_EX, () => {}); // the poll that was running has printed what it read
    await pause(); // that may have taken minutes, and the lead gets its whole time
    const deadline = this.clock.now() + waitMs;
    while (!(await settled())) {
      if (this.clock.now() < deadline) continue;
      await change(held);
      throw new AnswerRightError(
        "the lead did not finish what it has read in time; nothing changed, this machine still answers",
      );
    }
    // Past this time reading has gone on by itself, and there may be a message that nobody has answered.
    if (this.clock.now() >= (mine.closingUntil ?? 0))
      throw new AnswerRightError("this machine slept through the hand-over; nothing changed, it still answers");
    await change({ holder: null, epoch: this.later(from.epoch), to });
  }

  private threads(): LedgerThread[] {
    try {
      return JSON.parse(readFileSync(join(this.stateDir, "slack-threads.json"), "utf8")) as LedgerThread[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  /** Takes a right that was given to this machine, and reads on from where the other one stopped. */
  async take({ to, epoch, threads }: Handover): Promise<void> {
    if (to !== this.machine)
      throw new AnswerRightError(`this hand-over is for ${to}, not for this machine (${this.machine})`);
    await this.update((mine) => {
      if (mine.holder === this.machine && mine.epoch === epoch) return mine;
      if (mine.epoch >= epoch) throw new AnswerRightError("this hand-over is an old one: the right has moved since");
      // The threads first: a machine that may answer but reads from an old place would answer twice.
      this.replace("slack-threads.json", threads);
      return { holder: this.machine, epoch };
    });
  }

  /** Moves are numbered by the time: machines that did not see each other's moves still agree on which came last. */
  private later(epoch: number): number {
    return Math.max(epoch + 1, this.clock.now());
  }

  /**
   * The first right of all, or the one of a machine that is gone. The caller has seen that no other machine answers.
   * Returns the machine the right was given to before: the file from here still works there, until `drop` runs on it.
   */
  async takeAlone(): Promise<string | undefined> {
    const { to } = this.state();
    await this.update(({ epoch }) => ({ holder: this.machine, epoch: this.later(epoch) }));
    return to;
  }

  /** Stops answering here, with nobody to answer instead: for a machine that comes back after its right was taken. */
  async drop(): Promise<void> {
    await this.update(({ epoch }) => ({ holder: null, epoch: this.later(epoch) }));
    await this.locked("write", LOCK_EX, () => {});
  }
}
