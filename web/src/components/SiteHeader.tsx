import styles from "./SiteHeader.module.css";

/** Site header. The wordmark is not a heading: each page keeps its own h1. */
export function SiteHeader() {
  return (
    <header className={styles.header}>
      <div className={`container ${styles.inner}`}>
        <a href="/" className={styles.wordmark} aria-label="Exhume, home">
          Exhume
        </a>
        <p className={styles.tagline}>Dead contracts, raised and questioned.</p>
      </div>
    </header>
  );
}
