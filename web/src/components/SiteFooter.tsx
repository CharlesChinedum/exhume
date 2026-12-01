import styles from "./SiteFooter.module.css";

export const FOOTER_HONESTY_NOTE =
  "The BEC autopsy and port are hand-checked golden files; the worker runs no autopsy or codemod on request; only the séance runs live.";

/** `<base>/healthz`, or `undefined` in Static_Only_Mode. */
export function healthzUrl(workerBaseUrl: string | undefined): string | undefined {
  if (workerBaseUrl === undefined) return undefined;
  return `${workerBaseUrl.replace(/\/+$/, "")}/healthz`;
}

export interface SiteFooterProps {
  repoUrl?: string | undefined;
  workerBaseUrl?: string | undefined;
}

export function SiteFooter({ repoUrl, workerBaseUrl }: SiteFooterProps) {
  const health = healthzUrl(workerBaseUrl);
  return (
    <footer className={styles.footer}>
      <div className={`container ${styles.inner}`}>
        <p className={styles.note}>{FOOTER_HONESTY_NOTE}</p>
        {repoUrl !== undefined || health !== undefined ? (
          <ul className={styles.links}>
            {repoUrl !== undefined ? (
              <li>
                <a href={repoUrl}>GitHub repository</a>
              </li>
            ) : null}
            {health !== undefined ? (
              <li>
                <a href={health}>Worker health</a>
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
    </footer>
  );
}
