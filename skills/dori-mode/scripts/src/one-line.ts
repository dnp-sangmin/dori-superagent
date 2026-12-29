/**
 * One event, one line. The lead acts on lines, and the owner's come in by the same way: nothing a lane, a tool or a message
 * says may start a line of its own, for a reader that splits at any of the characters some program takes for a line end.
 */
export const oneLine = (text: string): string =>
  Bun.stripANSI(text)
    .replace(/\s*[\n\v\f\r\u0085\u2028\u2029]\s*/g, " ")
    // eslint-disable-next-line no-control-regex -- the pattern deliberately matches control characters to strip them
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");

/** A message's text in quotes, exact: JSON leaves some of the characters oneLine folds as they are. */
export const quoted = (text: string): string =>
  JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** How every watcher prints. A service writes both streams to the file the lead reads. */
export const say = (line: string): void => console.log(oneLine(line));
export const complain = (line: string): void => console.error(oneLine(line));
