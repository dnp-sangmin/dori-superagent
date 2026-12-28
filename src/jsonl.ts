import { closeSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";

/**
 * Appends one whole record. A writer that stopped mid-record (a full disk, a kill, a power cut) left no newline: start on
 * a fresh line, so its cut-off line stays one bad line and this record stays whole.
 */
export function appendJsonl(path: string, record: unknown, opts: { mode: number; sync?: boolean }): void {
  const fd = openSync(path, "a+", opts.mode);
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    const bytes = Buffer.from(`${torn ? "\n" : ""}${JSON.stringify(record)}\n`);
    // A disk that fills up takes part of a write and reports success; only the next write says ENOSPC.
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    if (opts.sync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const noted = new Set<string>();

/**
 * For a line that does not parse: true when it begins like a record, so it is a write cut off halfway (or the zeros a
 * power cut leaves), which its writer never saw succeed. It is named on stderr once. Anything else is damage to report.
 */
export function skipTorn(path: string, index: number, line: string): boolean {
  if (!line.startsWith('{"') && !line.startsWith("\0") && line !== "{") return false;
  const where = `${path}:${index + 1}`;
  if (!noted.has(where)) console.error(`skipped a record cut off mid-write: ${where}`);
  noted.add(where);
  return true;
}
