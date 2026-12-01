import { numberLines, planDiff } from "../diff/diff-plan.ts";
import type { DiffLine } from "../diff/line-diff.ts";
import { DiffRuns } from "./DiffRuns.tsx";
import styles from "./DiffView.module.css";

export interface DiffViewProps {
  lines: readonly DiffLine[];
  label?: string;
  /** Ids of collapsed runs that start expanded. Used by tests only. */
  initiallyExpanded?: readonly number[];
}

/**
 * Server component: numbers the lines and plans the collapsing at build time, then
 * hands plain data to the client component that owns the expand state.
 */
export function DiffView({ lines, label, initiallyExpanded }: DiffViewProps) {
  const plan = planDiff(numberLines(lines));
  return (
    <div className={styles.diff} role="region" aria-label={label ?? "Diff"} tabIndex={0}>
      <DiffRuns plan={plan} {...(initiallyExpanded ? { initiallyExpanded } : {})} />
    </div>
  );
}
