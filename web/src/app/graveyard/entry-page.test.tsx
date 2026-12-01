import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import EntryPage, { generateStaticParams } from "./[id]/page.tsx";

async function render(id: string): Promise<string> {
  const element = await EntryPage({ params: Promise.resolve({ id }) });
  return renderToStaticMarkup(element);
}

const FLAGGED_TEXT = "uint256 amount = uint256(cnt) * _value;";
const REMOVED_TEXT = "allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;";
const HONESTY = "The worker runs no autopsy and no codemod on request.";

/** Slice the markup of one step: from its heading id to the next step heading (or the end). */
function step(markup: string, id: string): string {
  const start = markup.indexOf(`id="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const rest = markup.slice(start + 1);
  const next = rest.search(/id="step-/);
  return next === -1 ? rest : rest.slice(0, next);
}

function removedRows(markup: string): string[] {
  return [...markup.matchAll(/<div class="[^"]*diff-remove[^"]*">(.*?)<\/div>/g)].map((m) => m[1] ?? "");
}

describe("entry page", () => {
  it("generateStaticParams returns exactly the two ids", () => {
    expect(generateStaticParams()).toEqual([{ id: "bec" }, { id: "bec-planted" }]);
  });

  it("an unknown id triggers notFound", async () => {
    await expect(render("nope")).rejects.toMatchObject({
      digest: expect.stringContaining("404"),
    });
  });

  for (const id of ["bec", "bec-planted"]) {
    it(`${id}: steps appear in order Autopsy, Resurrection, Séance`, async () => {
      const markup = await render(id);
      const a = markup.indexOf("I. Autopsy");
      const r = markup.indexOf("II. Resurrection");
      const s = markup.indexOf("III. Séance");
      expect(a).toBeGreaterThan(-1);
      expect(r).toBeGreaterThan(a);
      expect(s).toBeGreaterThan(r);
    });

    it(`${id}: honesty statement is in the Autopsy and Resurrection steps`, async () => {
      const markup = await render(id);
      expect(step(markup, "step-autopsy")).toContain(HONESTY);
      expect(step(markup, "step-resurrection")).toContain(HONESTY);
      expect(step(markup, "step-seance")).not.toContain(HONESTY);
    });
  }

  it("bec: flagged line 257 carries the marker and the source text", async () => {
    const markup = await render("bec");
    const autopsy = step(markup, "step-autopsy");
    const flagged = [...autopsy.matchAll(/<div class="[^"]*" data-flagged="true">(.*?)<\/div>/g)].map(
      (m) => m[1] ?? "",
    );
    const line257 = flagged.find((row) => row.includes(">257<"));
    expect(line257).toBeDefined();
    expect(line257).toContain("▶");
    expect(line257).toContain(FLAGGED_TEXT);
  });

  it("bec: diff has +, - and space markers", async () => {
    const resurrection = step(await render("bec"), "step-resurrection");
    expect(resurrection).toMatch(/<span class="[^"]*">\+<\/span>/);
    expect(resurrection).toMatch(/<span class="[^"]*">-<\/span>/);
    expect(resurrection).toMatch(/<span class="[^"]*"> <\/span>/);
  });

  it("bec: step rail links to the three step sections, in a Steps landmark", async () => {
    const markup = await render("bec");
    expect(markup).toMatch(/<nav[^>]*aria-label="Steps"/);
    const hrefs = [...markup.matchAll(/<a href="#([a-z]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual(["autopsy", "resurrection", "seance"]);
    for (const id of hrefs) expect(markup).toContain(`<section id="${id}"`);
    expect(markup).toMatch(/aria-hidden="true">→</);
  });
  it("bec: finding title is built from the autopsy data", async () => {
    const markup = await render("bec");
    expect(markup).toContain("Finding 1: unchecked multiplication in batchTransfer, line 257");
  });
  it("bec: has no planted label or expected-port-bug sentence", async () => {
    const markup = await render("bec");
    expect(markup).not.toContain("planted-bug demonstration");
    expect(markup).not.toContain("expected to report a port bug");
  });

  it("bec-planted: diff has exactly one removed line, the allowance decrement", async () => {
    const resurrection = step(await render("bec-planted"), "step-resurrection");
    const removed = removedRows(resurrection);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toContain(REMOVED_TEXT);
    expect(resurrection).not.toMatch(/diff-add/);
  });

  it("bec-planted: label, expected-port-bug and bec-autopsy sentences are present", async () => {
    const markup = await render("bec-planted");
    expect(markup).toContain("planted-bug demonstration");
    expect(step(markup, "step-resurrection")).toContain("The séance is expected to report a port bug.");
    expect(step(markup, "step-autopsy")).toContain(
      "The autopsy and the legacy source shown are those of bec.",
    );
  });
});
