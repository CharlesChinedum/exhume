/**
 * Writes `web/screenshots/panel/index.html`: every séance panel state in one standalone page, with the
 * built CSS and fonts of `.next` inlined. Run `pnpm --filter web gallery:panel` after `next build`.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { loadStaticData } from "../data/static-data.ts";
import { PanelGallery } from "./PanelGallery.tsx";

const webDir = process.cwd();
const staticDir = path.join(webDir, ".next", "static");

function cssFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? cssFiles(p) : p.endsWith(".css") ? [p] : [];
  });
}

it("renders the séance panel state gallery", () => {
  if (!fs.existsSync(staticDir)) {
    throw new Error("web/.next/static is missing. Run `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build` first.");
  }
  const css = cssFiles(staticDir)
    .sort()
    .map((file) =>
      // `url(../media/x.woff2)` is relative to the CSS file: make it an absolute file URL.
      fs.readFileSync(file, "utf8").replace(/url\((\.\.\/media\/[^)]+)\)/g, (_m, rel: string) => `url(${pathToFileURL(path.resolve(path.dirname(file), rel)).href})`),
    )
    .join("\n");
  const variableClasses = [...css.matchAll(/\.([\w-]+_variable)\b/g)].map((m) => m[1]).join(" ");

  const data = loadStaticData();
  const entry = (id: string) => {
    const e = data.entries.find((x) => x.id === id);
    if (e === undefined) throw new Error(`no entry ${id}`);
    return { name: e.name, causeOfDeath: e.causeOfDeath, plantedBugDemonstration: e.plantedBugDemonstration };
  };
  const body = renderToStaticMarkup(
    <PanelGallery becReport={data.becReport} plantedReport={data.plantedReport} becEntry={entry("bec")} plantedEntry={entry("bec-planted")} />,
  );
  const html = `<!doctype html><html lang="en" class="${variableClasses}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Séance panel states</title><style>${css}\n.gallery-state{margin:2rem 0}</style></head><body>${body}</body></html>`;
  const out = path.join(webDir, "screenshots", "panel", "index.html");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
});
