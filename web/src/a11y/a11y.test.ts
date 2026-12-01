import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import EntryPage, { generateMetadata } from "../app/graveyard/[id]/page.tsx";
import Home from "../app/page.tsx";
import { CLASS_LABEL, CLASS_SYMBOL, type Classification } from "../components/ClassBadge.tsx";
import { RunStateView } from "../components/SeancePanelView.tsx";

const SRC = join(process.cwd(), "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");
const globalsCss = read("app/globals.css");
const CLASSES: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];

async function pages(): Promise<{ name: string; markup: string }[]> {
  const out = [{ name: "home", markup: renderToStaticMarkup(Home()) }];
  for (const id of ["bec", "bec-planted"]) {
    const el = await EntryPage({ params: Promise.resolve({ id }) });
    out.push({ name: id, markup: renderToStaticMarkup(el) });
  }
  return out;
}

function token(name: string): string {
  const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(globalsCss);
  if (!m) throw new Error(`token --${name} not found`);
  return m[1]!;
}

type RGB = [number, number, number];
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;
function luminance([r, g, b]: RGB): number {
  const [R, G, B] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as RGB;
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
function ratio(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
function over(fg: RGB, alpha: number, bg: RGB): RGB {
  return fg.map((v, i) => v * alpha + bg[i]! * (1 - alpha)) as RGB;
}

describe("accessibility: markup", () => {
  it("each page has one h1 and a non-empty title; headings never skip a level", async () => {
    for (const { name, markup } of await pages()) {
      expect(markup.match(/<h1[\s>]/g)?.length, name).toBe(1);
      const levels = [...markup.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
      let prev = 0;
      for (const l of levels) {
        expect(l, `${name} heading order`).toBeLessThanOrEqual(prev + 1);
        prev = l;
      }
    }
    expect(read("app/layout.tsx")).toContain('<html lang="en">');
    expect(read("app/layout.tsx")).toMatch(/title:\s*"[^"]+"/);
    for (const id of ["bec", "bec-planted"]) {
      const meta = await generateMetadata({ params: Promise.resolve({ id }) });
      expect(String(meta.title).trim().length).toBeGreaterThan(0);
    }
  });

  it("interactive elements are native; focusable regions have names", async () => {
    for (const { name, markup } of await pages()) {
      expect(markup, name).not.toMatch(/onclick/i);
      for (const m of markup.matchAll(/<([a-z0-9]+)\b([^>]*)>/g)) {
        const [, tag, attrs] = m;
        if (/\btabindex="/.test(attrs!)) {
          expect(attrs, `${name}: <${tag}> with tabindex needs a name`).toMatch(/aria-label="[^"]+"/);
          expect(attrs, `${name}: <${tag}> with tabindex needs a role`).toMatch(/role="region"/);
        }
        if (/\brole="(button|link)"/.test(attrs!)) expect(["a", "button"]).toContain(tag);
      }
    }
  });

  it("every onClick in components is on a native <button>", () => {
    const dir = join(SRC, "components");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".tsx") && !x.includes(".test."))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/<(\w+)[^>]*\bonClick=/g)) {
        expect(m[1], f).toBe("button");
      }
    }
  });

  it("the Watch button is a native button; the live region announces phases only", () => {
    const busy = renderToStaticMarkup(
      createElement(RunStateView, {
        state: { kind: "busy", activeRunId: "r1", retryAfterSeconds: 3, cachedReport: null },
        onWatch: () => {},
      }),
    );
    expect(busy).toMatch(/<button type="button"[^>]*>Watch that run<\/button>/);
    const src = read("components/SeancePanelView.tsx");
    expect(src).toContain('role="status" aria-live="polite" aria-atomic="true"');
    expect(src).not.toMatch(/announcementFor[\s\S]{0,600}progress\.(calls|counts)/);
  });

  it("each class has a text label and a symbol, distinct from the others", () => {
    const symbols = new Set<string>();
    for (const c of CLASSES) {
      expect(CLASS_LABEL[c].length).toBeGreaterThan(0);
      expect(CLASS_SYMBOL[c].length).toBeGreaterThan(0);
      symbols.add(CLASS_SYMBOL[c]);
    }
    expect(symbols.size).toBe(CLASSES.length);
  });
});

describe("accessibility: styles", () => {
  const bg = rgb(token("bg"));
  const fg = rgb(token("fg"));

  it("text, accent and badge text meet 4.5:1", () => {
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(rgb(token("accent")), bg)).toBeGreaterThanOrEqual(4.5);
    // Badges set no colours of their own: fg on bg. Fail if a badge rule is added without a check.
    const css = [globalsCss, ...readdirSync(join(SRC, "components")).filter((f) => f.endsWith(".css")).map((f) => read(`components/${f}`))].join("\n");
    expect(css).not.toMatch(/\.class-badge|\.class-(match|exorcised|port-bug|reason)/);
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it("text over the tinted row backgrounds and dimmed line numbers meets 4.5:1", () => {
    const tints: [RGB, number][] = [
      [[240, 180, 60], 0.2],
      [[60, 200, 110], 0.18],
      [[240, 80, 90], 0.18],
    ];
    for (const [c, a] of tints) expect(ratio(fg, over(c, a, bg))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(over(fg, 0.7, bg), bg)).toBeGreaterThanOrEqual(4.5);
  });

  it("has :focus-visible and scrollable code containers", () => {
    expect(globalsCss).toMatch(/:focus-visible\s*{[^}]*outline:/);
    expect(globalsCss).toMatch(/pre,\s*\.code-container\s*{[^}]*overflow-x:\s*auto/);
    expect(globalsCss).not.toMatch(/outline:\s*(none|0)\b/);
    for (const f of ["AutopsyView", "DiffView", "ReportView"]) {
      expect(read(`components/${f}.module.css`)).toContain("overflow-x: auto");
    }
  });

  it("buttons are at least 44px tall", () => {
    expect(read("components/SeancePanel.module.css")).toMatch(/\.button\s*{[^}]*min-height:\s*44px/);
  });

  it("no fixed positioning, no fixed widths over 375px, no unguarded motion", () => {
    const files = [
      "app/globals.css",
      ...["AutopsyView", "DiffView", "HonestyStatement", "ReportView", "SeancePanel"].map((n) => `components/${n}.module.css`),
    ];
    for (const f of files) {
      const css = read(f);
      expect(css, f).not.toMatch(/position:\s*fixed/);
      for (const m of css.matchAll(/(?<![-\w])(?:min-)?width:\s*(\d+)px/g)) {
        expect(Number(m[1]), f).toBeLessThanOrEqual(375);
      }
      expect(css, f).not.toMatch(/transition|animation|scroll-behavior/);
    }
  });
});
