import type { Finding, SeanceReport } from "../../../engine/src/seance/types.ts";
import { ClassBadge, type Classification } from "./ClassBadge.tsx";
import type { VerdictEntry } from "../report/verdict.ts";
import { Verdict } from "./Verdict.tsx";
import styles from "./ReportView.module.css";

export interface ReportViewProps {
  report: SeanceReport;
  /** Plain entry fields for the verdict line. Optional. */
  entry?: VerdictEntry;
}

export const CLASS_EXPLANATION: Record<Classification, string> = {
  match: "Original and port behave the same.",
  "reason-modernised": "Both revert, with different revert data.",
  exorcised:
    "The original succeeds; the 0.8 port reverts with Panic(0x11), an arithmetic overflow check.",
  "port-bug": "Any other difference between original and port.",
};

const CLASS_ORDER: readonly Classification[] = [
  "match",
  "reason-modernised",
  "exorcised",
  "port-bug",
];

interface CallView {
  function: string;
  sender: string;
  value: string;
  calldata: string;
}

function sequenceOf(f: Finding): CallView[] {
  return [
    ...f.precedingCalls.map((c) => ({
      function: c.function,
      sender: c.sender,
      value: c.value,
      calldata: c.calldata,
    })),
    { function: f.function, sender: f.sender, value: f.value, calldata: f.calldata },
  ];
}

function siteText(f: Finding): string {
  if (f.site === undefined || f.site === "unattributed") return "unattributed";
  return `${f.site.id} (line ${f.site.location.line})`;
}

function FindingRow({ finding }: { finding: Finding }) {
  const calls = sequenceOf(finding);
  return (
    <li className={styles.finding} data-finding={finding.classification}>
      <p>
        <ClassBadge classification={finding.classification} /> <strong>{finding.function}</strong>
        {finding.unshrunk === true ? (
          <span className={styles.unshrunk}>not shrunk — {finding.unshrunkReason}</span>
        ) : null}
      </p>
      <p>
        Site: <code>{siteText(finding)}</code>
      </p>
      {finding.classification === "port-bug" ? (
        <p className={styles.fields}>
          Differing fields:{" "}
          {finding.differingFields.length === 0
            ? "none"
            : finding.differingFields.map((d) => (
                <span key={d} className={styles.tag}>
                  <code>{d}</code>
                </span>
              ))}
        </p>
      ) : null}
      <ol className={styles.sequence} aria-label="Shrunk sequence">
        {calls.map((c, i) => (
          <li key={i} className={styles.call}>
            <code>{c.function}</code> from <code>{c.sender}</code>, value <code>{c.value}</code>
            <code
              className={styles.code}
              role="region"
              aria-label={`Calldata of call ${i + 1}`}
              tabIndex={0}
            >
              {c.calldata}
            </code>
          </li>
        ))}
      </ol>
    </li>
  );
}

function FindingList({
  title,
  findings,
  emptyText,
}: {
  title: string;
  findings: Finding[];
  emptyText: string;
}) {
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {findings.length === 0 ? (
        <p>{emptyText}</p>
      ) : (
        <ul className={styles.findings}>
          {findings.map((f, i) => (
            <FindingRow key={i} finding={f} />
          ))}
        </ul>
      )}
    </section>
  );
}

export function ReportView({ report, entry }: ReportViewProps) {
  return (
    <div className={styles.report}>
      <Verdict report={report} entry={entry} />
      <ul className={styles.counts} aria-label="Divergence counts">
        {CLASS_ORDER.map((cls) => (
          <li key={cls} className={styles.count} data-class={cls}>
            <ClassBadge classification={cls} />
            <span className={styles.countValue} data-count={cls}>
              {report.counts[cls]}
            </span>
            <p className={styles.explanation}>{CLASS_EXPLANATION[cls]}</p>
          </li>
        ))}
      </ul>
      <p className={styles.summary}>
        <span data-total-calls>{report.totalCalls}</span> calls.{" "}
        {report.firstExorcismFuzzOrdinal === null ? (
          "No exorcism was found."
        ) : (
          <>
            First exorcism at fuzz call{" "}
            <span data-first-exorcism>{report.firstExorcismFuzzOrdinal}</span>.
          </>
        )}
      </p>
      <FindingList
        title="Exorcisms"
        findings={report.exorcisms}
        emptyText="No exorcism findings."
      />
      <FindingList
        title="Port bugs"
        findings={report.portBugs}
        emptyText="No port bug findings."
      />
    </div>
  );
}
