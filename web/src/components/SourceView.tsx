"use client";

import { useEffect, useRef, useState } from "react";
import { expandLabel, type SourceLine } from "./source-window.ts";
import styles from "./AutopsyView.module.css";

type Side = "above" | "below";

export interface SourceViewProps {
  /** Plain data from `sourceWindow`: strings and numbers only. */
  above: readonly SourceLine[];
  visible: readonly SourceLine[];
  below: readonly SourceLine[];
  /** 1-based numbers of the flagged lines. */
  flagged: readonly number[];
  /** Sides that start expanded. Used by tests only. */
  initiallyExpanded?: readonly Side[];
}

export function SourceView({ above, visible, below, flagged, initiallyExpanded = [] }: SourceViewProps) {
  const [open, setOpen] = useState<readonly Side[]>(initiallyExpanded);
  const bodyRef = useRef<HTMLElement>(null);
  const focusSide = useRef<Side | null>(null);
  const flaggedSet = new Set(flagged);

  // Moving focus to the first revealed line keeps keyboard users in place
  // after the button they pressed has been replaced by the lines.
  useEffect(() => {
    const side = focusSide.current;
    if (side === null) return;
    focusSide.current = null;
    const el = bodyRef.current?.querySelector<HTMLElement>(`[data-reveal-start="${side}"]`);
    if (el) {
      el.tabIndex = -1;
      el.focus();
    }
  }, [open]);

  const row = (line: SourceLine, revealStart?: Side) => {
    const isFlagged = flaggedSet.has(line.no);
    return (
      <div
        key={line.no}
        className={`${styles.line} ${isFlagged ? styles.flagged : ""}`}
        {...(isFlagged ? { "data-flagged": "true" } : {})}
        {...(revealStart ? { "data-reveal-start": revealStart } : {})}
      >
        <span className={styles.marker} aria-hidden="true">
          {isFlagged ? "▶" : " "}
        </span>
        <span className={styles.number} aria-hidden="true">
          {line.no}
        </span>
        <span className={styles.text}>{line.text}</span>
        {isFlagged ? <span className={styles.tag}>flagged</span> : null}
      </div>
    );
  };

  const expander = (side: Side, count: number) => (
    <div className={styles.hiddenRow}>
      <button
        type="button"
        className={styles.expand}
        aria-expanded="false"
        onClick={() => {
          focusSide.current = side;
          setOpen((prev) => [...prev, side]);
        }}
      >
        {expandLabel(count, side)}
      </button>
    </div>
  );

  const aboveOpen = open.includes("above");
  const belowOpen = open.includes("below");
  return (
    <pre className={styles.source} role="region" aria-label="Legacy source" tabIndex={0}>
      <code className={styles.code} ref={bodyRef}>
        {above.length > 0 && !aboveOpen ? expander("above", above.length) : null}
        {aboveOpen ? above.map((line, i) => row(line, i === 0 ? "above" : undefined)) : null}
        {visible.map((line) => row(line))}
        {belowOpen ? below.map((line, i) => row(line, i === 0 ? "below" : undefined)) : null}
        {below.length > 0 && !belowOpen ? expander("below", below.length) : null}
      </code>
    </pre>
  );
}
