import { verdictFor, type VerdictEntry, type VerdictTone } from "../report/verdict.ts";
import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import styles from "./Verdict.module.css";

const SYMBOL: Record<VerdictTone, string> = { good: "✕", bad: "▲", neutral: "●" };

export function Verdict({ report, entry }: { report: SeanceReport; entry?: VerdictEntry }) {
  const v = verdictFor(report, entry);
  return (
    <div className={styles.verdict} data-verdict={v.tone}>
      <p className={styles.headline}>
        <span className={styles.symbol} aria-hidden="true">
          {SYMBOL[v.tone]}
        </span>{" "}
        <strong>{v.headline}</strong>
      </p>
      {v.detail.map((line, i) => (
        <p key={i} className={styles.detail}>
          {line.map((seg, j) => ("code" in seg ? <code key={j}>{seg.code}</code> : <span key={j}>{seg.text}</span>))}
        </p>
      ))}
    </div>
  );
}
