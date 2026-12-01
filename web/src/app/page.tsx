import { LiveGraveyard } from "../components/LiveGraveyard.tsx";
import { workerBaseUrl } from "../config/worker-base-url.ts";
import { loadStaticData } from "../data/static-data.ts";
export default function Page() {
  const { entries } = loadStaticData();
  return (
    <main>
      <h1>Exhume: the graveyard</h1>
      <LiveGraveyard staticEntries={entries} baseUrl={workerBaseUrl} />
    </main>
  );
}
