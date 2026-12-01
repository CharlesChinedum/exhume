import Link from "next/link";
import type { EntrySummary } from "../data/static-data.ts";
import { ClassBadge, type Classification } from "./ClassBadge.tsx";
import styles from "./GraveyardList.module.css";

const ORDER: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];

/** 0xC5d105E6…793D -> 0xC5d1…793D. Display only; the full address stays in the DOM. */
function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Display only: "0.4.19+commit.c4cbbb05" -> "0.4.19". */
function displaySolc(version: string): string {
  return version.split("+")[0]!;
}

export function GraveyardList({ entries, note }: { entries: EntrySummary[]; note: string }) {
  return (
    <>
      <p role="note" className={styles.note}>
        {note}
      </p>
      <ul className={styles.grid}>
        {entries.map((e) => {
          const counts = e.lastReport.available ? e.lastReport.counts : null;
          const total = counts === null ? 0 : ORDER.reduce((n, c) => n + counts[c], 0);
          return (
            <li key={e.id} className={styles.card}>
              {e.plantedBugDemonstration ? (
                <span className={styles.stamp} aria-hidden="true">
                  DEMONSTRATION
                </span>
              ) : null}
              <h2 className={styles.title}>
                <Link href={`/graveyard/${e.id}`} className={styles.link}>
                  {e.name}
                </Link>
              </h2>
              <p className={styles.epitaph}>
                <span aria-hidden="true">† </span>
                {e.causeOfDeath}
              </p>
              {e.plantedBugDemonstration ? <p className={styles.planted}>planted-bug demonstration</p> : null}
              <div className={styles.meta}>
                <span className="visually-hidden">Address </span>
                <code className={styles.address} title={e.address}>
                  <span className={styles.addressFull}>{e.address}</span>
                  <span className={styles.addressShort} aria-hidden="true">
                    {shortAddress(e.address)}
                  </span>
                </code>
                <span className="visually-hidden">Compiler </span>
                <span className={styles.solc}>solc {displaySolc(e.solcVersion)}</span>
              </div>
              {counts !== null ? (
                <>
                  <div className={styles.bar} aria-hidden="true">
                    {total > 0
                      ? ORDER.filter((c) => counts[c] > 0).map((c) => (
                          <span
                            key={c}
                            className={styles.segment}
                            data-class={c}
                            style={{ width: `${(counts[c] / total) * 100}%` }}
                          />
                        ))
                      : null}
                  </div>
                  <ul className={styles.legend} aria-label={`Séance counts for ${e.name}`}>
                    {ORDER.map((c) => (
                      <li key={c}>
                        <ClassBadge classification={c} />: <span className={styles.count}>{counts[c]}</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className={styles.none}>no cached report</p>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
