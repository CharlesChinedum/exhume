import Link from "next/link";
import { LiveGraveyard } from "../components/LiveGraveyard.tsx";
import { workerBaseUrl } from "../config/worker-base-url.ts";
import { loadStaticData } from "../data/static-data.ts";
import styles from "./page.module.css";

const INTRO =
  "Exhume autopsies dead pre-0.8 Solidity contracts, ports them to 0.8, then holds a séance: it fuzzes the original mainnet bytecode against the port and classifies every difference.";

export default function Page() {
  const { entries } = loadStaticData();
  return (
    <main>
      <h1>Exhume: the graveyard</h1>
      <p className={styles.intro}>{INTRO}</p>
      <p className={styles.steps}>
        I Autopsy <span aria-hidden="true">→</span> II Resurrection <span aria-hidden="true">→</span> III Séance
      </p>
      <Link href="/graveyard/bec#seance" className={styles.cta}>
        Hold a séance on BEC <span aria-hidden="true">→</span>
      </Link>
      <LiveGraveyard staticEntries={entries} baseUrl={workerBaseUrl} />
    </main>
  );
}
