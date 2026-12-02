import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

/**
 * Dev-only state gallery (`pnpm --filter web gallery:panel`). Never part of `pnpm test` or the build.
 * It renders the panel with the class names of the real `next build` output, so `.next` must exist.
 * `*.module.css` imports resolve to a class-name map recovered from the built CSS: a module is matched
 * to the hash prefix whose built class names equal the module's own class names.
 */
const nextDir = path.resolve(import.meta.dirname, ".next");

function builtCss(): string {
  const dir = path.join(nextDir, "static");
  if (!fs.existsSync(dir)) {
    throw new Error("web/.next/static is missing. Run `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build` first.");
  }
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".css")) files.push(p);
    }
  };
  walk(dir);
  if (files.length === 0) throw new Error("No CSS in web/.next/static. Run the production build first.");
  return files.sort().map((f) => fs.readFileSync(f, "utf8")).join("\n");
}

function classNames(css: string): Set<string> {
  return new Set([...css.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1] as string));
}

function builtModuleMap(sourceCss: string, built: string): Record<string, string> {
  const local = classNames(sourceCss);
  const byPrefix = new Map<string, Set<string>>();
  for (const m of built.matchAll(/\.([\w-]{6})_([A-Za-z][\w-]*)/g)) {
    const prefix = m[1] as string;
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, new Set());
    byPrefix.get(prefix)!.add(m[2] as string);
  }
  for (const [prefix, names] of byPrefix) {
    if (names.size === local.size && [...local].every((n) => names.has(n))) {
      return Object.fromEntries([...local].map((n) => [n, `${prefix}_${n}`]));
    }
  }
  throw new Error(`No built CSS module matches the class names ${[...local].join(", ")}. Rebuild with \`pnpm --filter web build\`.`);
}

const VIRTUAL = "\0exhume-built-css:";

function builtCssModules(): Plugin {
  return {
    name: "exhume-gallery-built-css-modules",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source.startsWith(VIRTUAL)) return source;
      if (!source.endsWith(".module.css")) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved ? `${VIRTUAL}${resolved.id.split("?")[0]}.js` : null;
    },
    load(id) {
      if (!id.startsWith(VIRTUAL)) return null;
      const map = builtModuleMap(fs.readFileSync(id.slice(VIRTUAL.length, -3), "utf8"), builtCss());
      return `export default ${JSON.stringify(map)};`;
    },
  };
}


export default defineConfig({
  plugins: [builtCssModules()],
  test: { include: ["src/gallery/*.gallery.tsx"], testTimeout: 60_000 },
});
