import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AutopsyView } from "../../../components/AutopsyView.tsx";
import { DiffView } from "../../../components/DiffView.tsx";
import { HonestyStatement } from "../../../components/HonestyStatement.tsx";
import { SeancePanel } from "../../../components/SeancePanel.tsx";
import { workerBaseUrl } from "../../../config/worker-base-url.ts";
import { loadStaticData } from "../../../data/static-data.ts";
import { lineDiff } from "../../../diff/line-diff.ts";
import styles from "./page.module.css";

export const dynamicParams = false;

const ENTRY_IDS = ["bec", "bec-planted"] as const;
type EntryId = (typeof ENTRY_IDS)[number];


function isEntryId(id: string): id is EntryId {
  return (ENTRY_IDS as readonly string[]).includes(id);
}

export function generateStaticParams(): { id: string }[] {
  return ENTRY_IDS.map((id) => ({ id }));
}

const STEPS = [
  { id: "autopsy", numeral: "I", name: "Autopsy" },
  { id: "resurrection", numeral: "II", name: "Resurrection" },
  { id: "seance", numeral: "III", name: "Séance" },
] as const;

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
    <main className={styles.page}>
      <h1>{entry.name}</h1>
      <p className={styles.meta}>
        <code>{entry.address}</code>, solc {entry.solcVersion}. Cause of death: {entry.causeOfDeath}.
      </p>
      {planted ? <p className={styles.label}>planted-bug demonstration</p> : null}
      <nav className={styles.rail} aria-label="Steps">
        <ol className={styles.steps}>
          {STEPS.map((step, i) => (
            <li key={step.id} className={styles.stepItem}>
              <a href={`#${step.id}`}>
                <span className={styles.numeral}>{step.numeral}</span> {step.name}
              </a>
              {i < STEPS.length - 1 ? (
                <span className={styles.arrow} aria-hidden="true">
                  →
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </nav>
      <section id="autopsy" className={styles.step} aria-labelledby="step-autopsy">
        <h2 id="step-autopsy">I. Autopsy</h2>
        {planted ? (
          <p className={styles.callout}>The autopsy and the legacy source shown are those of bec.</p>
        ) : null}
        <AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} />
        <HonestyStatement />
      </section>
      <section id="resurrection" className={styles.step} aria-labelledby="step-resurrection">
        <h2 id="step-resurrection">II. Resurrection</h2>
        {planted ? (
          <>
            <p className={styles.callout}>
              planted-bug demonstration: the golden port with one allowance decrement removed.
            </p>
            <p className={styles.callout}>The séance is expected to report a port bug.</p>
          </>
        ) : null}
        <DiffView
          lines={diff}
          label={planted ? "Golden port against planted port" : "Legacy source against golden port"}
        />
        <HonestyStatement />
      </section>
      <section id="seance" className={styles.step} aria-labelledby="step-seance">
        <h2 id="step-seance">III. Séance</h2>
        <SeancePanel
          entryId={id}
          baseUrl={workerBaseUrl}
          staticReport={report}
          entry={{
            name: entry.name,
            causeOfDeath: entry.causeOfDeath,
            plantedBugDemonstration: entry.plantedBugDemonstration,
          }}
        />
      </section>
    </main>
  );
}
