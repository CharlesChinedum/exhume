/**
 * Pure, server-safe helpers for the autopsy source view. Everything is plain data
 * (strings and numbers), so the result can be passed to a client component.
 */

/** Lines shown above the first and below the last flagged line. */
export const SOURCE_CONTEXT_LINES = 12;

export interface SourceLine {
  /** 1-based line number in the file. */
  no: number;
  text: string;
}

export interface SourceWindow {
  /** Hidden lines above the window, in order (empty when none). */
  above: SourceLine[];
  /** The window: first flagged line minus 12 to last flagged line plus 12, clamped. */
  visible: SourceLine[];
  /** Hidden lines below the window, in order (empty when none). */
  below: SourceLine[];
}

/** Split on LF or CRLF. One trailing line terminator does not start a new line. */
export function splitSourceLines(source: string): string[] {
  const lines = source.split(/\r\n|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Window around the flagged lines. With no flagged line in the file there is nothing
 * to centre on, so the whole file is visible.
 */
export function sourceWindow(
  source: string,
  flaggedLines: readonly number[],
  context: number = SOURCE_CONTEXT_LINES,
): SourceWindow {
  const all: SourceLine[] = splitSourceLines(source).map((text, i) => ({ no: i + 1, text }));
  const inFile = flaggedLines.filter((n) => n >= 1 && n <= all.length);
  if (inFile.length === 0) return { above: [], visible: all, below: [] };
  const first = Math.max(1, Math.min(...inFile) - context);
  const last = Math.min(all.length, Math.max(...inFile) + context);
  return {
    above: all.slice(0, first - 1),
    visible: all.slice(first - 1, last),
    below: all.slice(last),
  };
}

/** "Show 244 lines above", "Show 1 line below". */
export function expandLabel(count: number, side: "above" | "below"): string {
  return `Show ${count} ${count === 1 ? "line" : "lines"} ${side}`;
}
