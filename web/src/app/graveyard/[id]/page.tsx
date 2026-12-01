import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AutopsyView } from "../../../components/AutopsyView.tsx";
import { ClassBadge, type Classification } from "../../../components/ClassBadge.tsx";
import { DiffView } from "../../../components/DiffView.tsx";
import { HonestyStatement } from "../../../components/HonestyStatement.tsx";
import { loadStaticData } from "../../../data/static-data.ts";
import { lineDiff } from "../../../diff/line-diff.ts";

export const dynamicParams = false;

const ENTRY_IDS = ["bec", "bec-planted"] as const;
type EntryId = (typeof ENTRY_IDS)[number];

const CLASS_ORDER: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];

function isEntryId(id: string): id is EntryId {
  return (ENTRY_IDS as readonly string[]).includes(id);
}

export function generateStaticParams(): { id: string }[] {
  return ENTRY_IDS.map((id) => ({ id }));
}

interface PageProps {
  params: Promise<{ id: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  if (!isEntryId(id)) return { title: "Not found | Exhume" };
  const entry = loadStaticData().entries.find((e) => e.id === id);
  return { title: `${entry?.name ?? id} | Exhume` };
}

export default async function EntryPage({ params }: PageProps) {
  const { id } = await params;
  if (!isEntryId(id)) notFound();

  const data = loadStaticData();
  const entry = data.entries.find((e) => e.id === id);
  if (entry === undefined) notFound();

  const planted = id === "bec-planted";
  const report = planted ? data.plantedReport : data.becReport;
  const diff = planted ? lineDiff(data.golden, data.planted) : lineDiff(data.legacySource, data.golden);

  return (
    <main>
      <h1>{entry.name}</h1>
      <p>
        <code>{entry.address}</code>, solc {entry.solcVersion}. Cause of death: {entry.causeOfDeath}.
      </p>
      {planted ? <p>planted-bug demonstration</p> : null}

      <section aria-labelledby="step-autopsy">
        <h2 id="step-autopsy">1. Autopsy</h2>
        {planted ? (
          <p>The autopsy and the legacy source shown are those of bec.</p>
        ) : null}
        <AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} />
        <HonestyStatement />
      </section>

      <section aria-labelledby="step-resurrection">
        <h2 id="step-resurrection">2. Resurrection</h2>
        {planted ? (
          <>
            <p>planted-bug demonstration: the golden port with one allowance decrement removed.</p>
            <p>The séance is expected to report a port bug.</p>
          </>
        ) : null}
        <DiffView
          lines={diff}
          label={planted ? "Golden port against planted port" : "Legacy source against golden port"}
        />
        <HonestyStatement />
      </section>

      <section aria-labelledby="step-seance">
        <h2 id="step-seance">3. Séance</h2>
        <p role="note">Live séances are unavailable. The summary below is the build-time report.</p>
        <ul aria-label="Séance counts">
          {CLASS_ORDER.map((c) => (
            <li key={c}>
              <ClassBadge classification={c} />: {report.counts[c]}
            </li>
          ))}
        </ul>
        <p>Total calls: {report.totalCalls}</p>
        <p>
          {report.firstExorcismFuzzOrdinal === null
            ? "No exorcism was found."
            : `First exorcism at fuzz call ${report.firstExorcismFuzzOrdinal}.`}
        </p>
      </section>
    </main>
  );
}
