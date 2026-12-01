import type { DiffLine } from "./line-diff.ts";

/**
 * Pure, server-safe helpers that turn `lineDiff` output into a display plan:
 * line numbers, and collapsing of long unchanged runs. Everything here is plain
 * data (strings and numbers), so a plan can be passed to a client component.
 */

/** Unchanged lines kept on each side of a change. */
export const CONTEXT_LINES = 3;
/** A run collapses only when doing so hides at least this many lines. */
export const MIN_HIDDEN_LINES = 5;

export interface NumberedLine extends DiffLine {
  /** 1-based line number in the old text; null for added lines. */
  oldNo: number | null;
  /** 1-based line number in the new text; null for removed lines. */
  newNo: number | null;
}

/** Add old and new line numbers to a `lineDiff` result. */
export function numberLines(lines: readonly DiffLine[]): NumberedLine[] {
  let oldNo = 0;
  let newNo = 0;
  return lines.map((line) => {
    if (line.kind !== "add") oldNo++;
    if (line.kind !== "remove") newNo++;
    return {
      kind: line.kind,
      text: line.text,
      oldNo: line.kind === "add" ? null : oldNo,
      newNo: line.kind === "remove" ? null : newNo,
    };
  });
}

export type PlanSegment =
  | { type: "lines"; lines: NumberedLine[] }
  | { type: "hidden"; id: number; lines: NumberedLine[] };

/**
 * Collapse rule. Take each maximal run of consecutive unchanged lines, of length L.
 * Keep 3 context lines next to every change that borders the run: the 3 lines after
 * a change and the 3 lines before a change. An interior run has two bordering changes,
 * a run at the start or end of the file has one (context on that side only), and a run
 * with no bordering change (identical texts) has none. The run collapses only when the
 * rest, L minus its context lines, is at least 5 lines; otherwise it is shown whole.
 * - interior: hides L-6, collapses when L >= 11
 * - at a file edge: hides L-3, collapses when L >= 8
 * - isolated: hides L, collapses when L >= 5
 * Hidden segments get ids 0, 1, 2, ... in order. Concatenating every segment's
 * lines in order gives back the input.
 */
export function planDiff(lines: readonly NumberedLine[]): PlanSegment[] {
  const plan: PlanSegment[] = [];
  let shown: NumberedLine[] = [];
  let nextId = 0;
  const flush = (): void => {
    if (shown.length > 0) plan.push({ type: "lines", lines: shown });
    shown = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind !== "same") {
      shown.push(line);
      i++;
      continue;
    }
    let end = i;
    while (end < lines.length && lines[end]!.kind === "same") end++;
    const run = lines.slice(i, end);
    const head = i > 0 ? CONTEXT_LINES : 0;
    const tail = end < lines.length ? CONTEXT_LINES : 0;
    if (run.length - head - tail < MIN_HIDDEN_LINES) {
      shown.push(...run);
    } else {
      shown.push(...run.slice(0, head));
      flush();
      plan.push({ type: "hidden", id: nextId++, lines: run.slice(head, run.length - tail) });
      shown.push(...run.slice(run.length - tail));
    }
    i = end;
  }
  flush();
  return plan;
}

export type DiffBlock =
  | { type: "same"; line: NumberedLine; runStart?: number }
  | { type: "change"; removes: NumberedLine[]; adds: NumberedLine[] }
  | { type: "collapsed"; id: number; lines: NumberedLine[] };

/**
 * Flatten a plan into render blocks. Hidden segments whose id is in `expanded`
 * become ordinary unchanged lines (the first one carries `runStart`, the id of its run); the others
 * become a `collapsed` block. Consecutive changed lines form one `change` block,
 * with removed lines and added lines in their original relative order.
 */
export function toBlocks(plan: readonly PlanSegment[], expanded: ReadonlySet<number>): DiffBlock[] {
  const blocks: DiffBlock[] = [];
  let change: { type: "change"; removes: NumberedLine[]; adds: NumberedLine[] } | null = null;
  const pushLine = (line: NumberedLine, runStart: number | undefined): void => {
    if (line.kind === "same") {
      change = null;
      blocks.push(runStart === undefined ? { type: "same", line } : { type: "same", line, runStart });
      return;
    }
    if (change === null) {
      change = { type: "change", removes: [], adds: [] };
      blocks.push(change);
    }
    (line.kind === "remove" ? change.removes : change.adds).push(line);
  };
  for (const segment of plan) {
    if (segment.type === "lines") {
      for (const line of segment.lines) pushLine(line, undefined);
    } else if (expanded.has(segment.id)) {
      segment.lines.forEach((line, k) => pushLine(line, k === 0 ? segment.id : undefined));
    } else {
      change = null;
      blocks.push({ type: "collapsed", id: segment.id, lines: segment.lines });
    }
  }
  return blocks;
}
