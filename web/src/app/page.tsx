import { GraveyardList } from "../components/GraveyardList.tsx";
import { loadStaticData } from "../data/static-data.ts";

export default function Page() {
  const { entries } = loadStaticData();
  return (
    <main>
      <h1>Exhume: the graveyard</h1>
      <GraveyardList entries={entries} note="Live séances are unavailable. The counts shown are from build-time data." />
    </main>
  );
}
