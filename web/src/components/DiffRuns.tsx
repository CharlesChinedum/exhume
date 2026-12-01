"use client";

import { useEffect, useRef, useState } from "react";
import { type NumberedLine, type PlanSegment, toBlocks } from "../diff/diff-plan.ts";
import type { DiffLine } from "../diff/line-diff.ts";
import styles from "./DiffView.module.css";

const MARKER: Record<DiffLine["kind"], string> = {
  add: "+",
  remove: "-",
  same: " ",
};

export interface DiffRunsProps {
  /** Plain data from `planDiff`: strings and numbers only. */
  plan: readonly PlanSegment[];
  /** Ids of hidden runs that start expanded. Used by tests only. */
  initiallyExpanded?: readonly number[];
}

function Row({ line, runStart }: { line: NumberedLine; runStart?: number | undefined }) {
  const extra = runStart === undefined ? {} : { "data-run-start": runStart };
  return (
    <div className={`${styles.row} ${styles[line.kind]} diff-${line.kind}`} {...extra}>
      <span className={styles.nums} aria-hidden="true">
        <span className={styles.numOld}>{line.oldNo}</span>
        <span className={styles.numNew}>{line.newNo}</span>
      </span>
      <span className={styles.marker}>{MARKER[line.kind]}</span>
      <span className={styles.text}>{line.text}</span>
    </div>
  );
}

export function DiffRuns({ plan, initiallyExpanded = [] }: DiffRunsProps) {
  const [expanded, setExpanded] = useState<readonly number[]>(initiallyExpanded);
  const bodyRef = useRef<HTMLDivElement>(null);
  const focusRun = useRef<number | null>(null);

  // Moving focus to the first revealed line keeps keyboard users in place
  // after the button they pressed has been replaced by the lines.
  useEffect(() => {
    const id = focusRun.current;
    if (id === null) return;
    focusRun.current = null;
    const el = bodyRef.current?.querySelector<HTMLElement>(`[data-run-start="${id}"]`);
    if (el) {
      el.tabIndex = -1;
      el.focus();
    }
  }, [expanded]);

  const blocks = toBlocks(plan, new Set(expanded));
  return (
    <div className={styles.body} ref={bodyRef}>
      {blocks.map((block, i) => {
        if (block.type === "same") {
          return <Row key={i} line={block.line} runStart={block.runStart} />;
        }
        if (block.type === "change") {
          return (
            <div key={i} className={styles.change}>
              {block.removes.map((line, k) => (
                <Row key={`r${k}`} line={line} />
              ))}
              {block.adds.map((line, k) => (
                <Row key={`a${k}`} line={line} />
              ))}
            </div>
          );
        }
        const n = block.lines.length;
        const noun = n === 1 ? "line" : "lines";
        return (
          <div key={i} className={styles.collapsed}>
            <span aria-hidden="true">…</span>
            <button
              type="button"
              className={styles.expand}
              aria-expanded="false"
              aria-label={`Show ${n} unchanged ${noun}`}
              onClick={() => {
                focusRun.current = block.id;
                setExpanded((prev) => [...prev, block.id]);
              }}
            >
              {`${n} unchanged ${noun}`}
            </button>
          </div>
        );
      })}
    </div>
  );
}
