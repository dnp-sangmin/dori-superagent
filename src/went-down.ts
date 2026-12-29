/**
 * What a reopened agent is told, as an argument of the command that opens it. The engine holds a turn that was cut off
 * until someone speaks, so without it such an agent stays idle with its monitors running.
 */
export const WENT_DOWN = [
  "This machine or your terminal went down, and your session was reopened.",
  // A pause that was not confirmed, and a question only asked on the screen, are on no record.
  "If you were told to wait, or you wait for an answer or an approval, keep waiting. Otherwise go on from where you stopped.",
  "Look first whether the command that ran at that moment took effect, and do not do it twice.",
  "If it was a merge, a push or a deploy and you cannot tell, ask before you do it again.",
  "Look also which of your monitors and background jobs still run before you start one again.",
  "This lifts no hold and approves nothing.",
].join(" ");
