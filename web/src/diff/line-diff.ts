import { diffLines } from "diff";

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

/**
 * Strip one trailing `\r` from every line so CRLF and LF texts compare equal, and drop
 * one final newline so a difference only in the final newline is ignored.
 */
function normalise(text: string): string {
  const joined = text
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .join("\n");
  return joined.endsWith("\n") ? joined.slice(0, -1) : joined;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const out: DiffLine[] = [];
  for (const part of diffLines(normalise(oldText), normalise(newText))) {
    if (part.value === "") continue;
    const lines = part.value.split("\n");
    if (part.value.endsWith("\n")) lines.pop();
    const kind = part.added ? "add" : part.removed ? "remove" : "same";
    for (const text of lines) out.push({ kind, text });
  }
  return out;
}
