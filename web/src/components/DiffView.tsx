import type { DiffLine } from "../diff/line-diff.ts";
import styles from "./DiffView.module.css";

const MARKER: Record<DiffLine["kind"], string> = {
  add: "+",
  remove: "-",
  same: " ",
};

export interface DiffViewProps {
  lines: readonly DiffLine[];
  label?: string;
}

export function DiffView({ lines, label }: DiffViewProps) {
  return (
    <div
      className={styles.diff}
      role="region"
      aria-label={label ?? "Diff"}
      tabIndex={0}
    >
      <code>
        {lines.map((line, i) => (
          <div
            key={i}
            className={`${styles.row} ${styles[line.kind]} diff-${line.kind}`}
          >
            <span className={styles.marker}>{MARKER[line.kind]}</span>
            {line.text}
          </div>
        ))}
      </code>
    </div>
  );
}
