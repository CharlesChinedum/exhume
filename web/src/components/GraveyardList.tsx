import Link from "next/link";
import type { EntrySummary } from "../data/static-data.ts";
import { ClassBadge, type Classification } from "./ClassBadge.tsx";

const ORDER: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];

export function GraveyardList({ entries, note }: { entries: EntrySummary[]; note: string }) {
  return (
    <>
      <p role="note">{note}</p>
      <ul>
        {entries.map((e) => (
          <li key={e.id}>
            <h2>
              <Link href={`/graveyard/${e.id}`}>{e.name}</Link>
            </h2>
            {e.plantedBugDemonstration ? <p>planted-bug demonstration</p> : null}
            <dl>
              <dt>Cause of death</dt>
              <dd>{e.causeOfDeath}</dd>
              <dt>Address</dt>
              <dd>
                <code>{e.address}</code>
              </dd>
              <dt>Compiler</dt>
              <dd>solc {e.solcVersion}</dd>
            </dl>
            {e.lastReport.available && e.lastReport.counts !== null ? (
              <ul aria-label={`Séance counts for ${e.name}`}>
                {ORDER.map((c) => (
                  <li key={c}>
                    <ClassBadge classification={c} />: {e.lastReport.counts![c]}
                  </li>
                ))}
              </ul>
            ) : (
              <p>no cached report</p>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
