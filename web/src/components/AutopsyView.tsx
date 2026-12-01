import type { AutopsyFile, AutopsySite } from "../data/static-data.ts";
import styles from "./AutopsyView.module.css";
import { sourceWindow } from "./source-window.ts";
import { SourceView } from "./SourceView.tsx";

export interface AutopsyViewProps {
  autopsy: AutopsyFile;
  legacySource: string;
  /** Source sides that start expanded. Used by tests only. */
  initiallyExpanded?: readonly ("above" | "below")[];
}

const OPERATOR_WORD: Record<string, string> = {
  "*": "multiplication",
  "+": "addition",
  "-": "subtraction",
};

/** "Finding 1: unchecked multiplication in batchTransfer, line 257". */
export function findingTitle(site: AutopsySite, index: number): string {
  const word = OPERATOR_WORD[site.operator] ?? site.operator;
  return `Finding ${index + 1}: unchecked ${word} in ${site.function}, line ${site.location.line}`;
}

/** Label for an operand: `<name>.length` for an array length, the bare name for every other kind. */
export function operandLabel(op: { kind: string; name?: string }): string {
  const name = op.name ?? "";
  return op.kind === "arrayLength" ? `${name}.length` : name;
}

export function AutopsyView({ autopsy, legacySource, initiallyExpanded }: AutopsyViewProps) {
  const flagged = autopsy.sites.map((s) => s.location.line);
  const win = sourceWindow(legacySource, flagged);
  return (
    <div className={styles.autopsy}>
      <div className={styles.card}>
        <p className={styles.eyebrow}>CASE FILE</p>
        <ul className={styles.sites} aria-label="Autopsy findings">
          {autopsy.sites.map((site, index) => (
            <li key={site.id} className={styles.site} data-site-id={site.id}>
              <h3 className={styles.title}>{findingTitle(site, index)}</h3>
              <dl className={styles.facts}>
                <div className={styles.fact}>
                  <dt>Function</dt>
                  <dd>
                    <code>{site.function}</code>
                  </dd>
                </div>
                <div className={styles.fact}>
                  <dt>Operator</dt>
                  <dd>
                    <code>{site.operator}</code>
                  </dd>
                </div>
                <div className={styles.fact}>
                  <dt>Operands</dt>
                  <dd>
                    <ul className={styles.plain} aria-label="Operands">
                      {site.operands.map((op, i) => (
                        <li key={i}>
                          <code>{operandLabel(op)}</code>: <code>{op.type}</code>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div className={styles.fact}>
                  <dt>Precondition hint</dt>
                  <dd>
                    <ul className={styles.plain} aria-label="Preconditions">
                      {site.precondition.map((p, i) => (
                        <li key={i}>{p.hint}</li>
                      ))}
                    </ul>
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      </div>
      <SourceView
        above={win.above}
        visible={win.visible}
        below={win.below}
        flagged={flagged}
        {...(initiallyExpanded ? { initiallyExpanded } : {})}
      />
    </div>
  );
}
