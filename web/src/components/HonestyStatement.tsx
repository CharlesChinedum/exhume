import styles from "./HonestyStatement.module.css";

export function HonestyStatement() {
  return (
    <div className={styles.honesty} role="note">
      <span className={styles.stamp}>Hand-checked</span>
      <div className={styles.text}>
        <p>The BEC autopsy and the BEC port are hand-checked golden files.</p>
        <p>The worker runs no autopsy and no codemod on request.</p>
        <p>Only the séance runs live.</p>
      </div>
    </div>
  );
}
