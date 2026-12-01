import type { AutopsyFile } from "../data/static-data.ts";
import styles from "./AutopsyView.module.css";

export interface AutopsyViewProps {
  autopsy: AutopsyFile;
  legacySource: string;
}

export function AutopsyView({ autopsy, legacySource }: AutopsyViewProps) {
  const flagged = new Set(autopsy.sites.map((s) => s.location.line));
  const lines = legacySource.split(/\r\n|\n/);

  return (
    <div className={styles.autopsy}>
      <ul className={styles.sites} aria-label="Autopsy findings">
        {autopsy.sites.map((site) => (
          <li key={site.id} className={styles.site} data-site-id={site.id}>
            <p>
              <strong>{site.function}</strong> — operator{" "}
              <code>{site.operator}</code>, line {site.location.line}
            </p>
            <ul aria-label="Operands">
              {site.operands.map((op, i) => (
                <li key={i}>
                  <code>{op.name}</code>: <code>{op.type}</code>
                </li>
              ))}
            </ul>
            <ul aria-label="Preconditions">
              {site.precondition.map((p, i) => (
                <li key={i}>{p.hint}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <pre
        className={styles.source}
        role="region"
        aria-label="Legacy source"
        tabIndex={0}
      >
        <code>
          {lines.map((text, i) => {
            const n = i + 1;
            const isFlagged = flagged.has(n);
            return (
              <div
                key={n}
                className={`${styles.line} ${isFlagged ? styles.flagged : ""}`}
                {...(isFlagged ? { "data-flagged": "true" } : {})}
              >
                <span className={styles.marker}>{isFlagged ? "▶" : " "}</span>
                <span className={styles.number}>{n}</span>
                <span className={styles.text}>{text}</span>
              </div>
            );
          })}
        </code>
      </pre>
    </div>
  );
}
