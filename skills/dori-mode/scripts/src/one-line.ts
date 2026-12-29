/**
 * One event, one line. The lead acts on lines, and the owner's come in by the same way: nothing a lane, a tool or a message
 * says may start a line of its own, for a reader that splits at any of the characters some program takes for a line end.
 */
export const oneLine = (text: string): string =>
  Bun.stripANSI(text)
    .replace(/\s*[\n\v\f\r\u0085\u2028\u2029]\s*/g, " ")
    // eslint-disable-next-line no-control-regex -- the pattern deliberately matches control characters to strip them
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");

/** How every watcher prints. */
export const say = (line: string): void => console.log(oneLine(line));
