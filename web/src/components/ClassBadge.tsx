import styles from "./ClassBadge.module.css";

export type Classification = "match" | "reason-modernised" | "exorcised" | "port-bug";

export const CLASS_LABEL: Record<Classification, string> = {
  match: "match",
  "reason-modernised": "reason-modernised",
  exorcised: "exorcised",
  "port-bug": "port bug",
};

export const CLASS_SYMBOL: Record<Classification, string> = {
  match: "●",
  "reason-modernised": "◐",
  exorcised: "✕",
  "port-bug": "▲",
};

export function ClassBadge({ classification }: { classification: Classification }) {
  return (
    <span className={`class-badge class-${classification} ${styles.badge}`} data-class={classification}>
      <span aria-hidden="true">{CLASS_SYMBOL[classification]}</span> {CLASS_LABEL[classification]}
    </span>
  );
}
