import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Home from "./page.tsx";

const SENTENCE =
  "Exhume autopsies dead pre-0.8 Solidity contracts, ports them to 0.8, then holds a séance: it fuzzes the original mainnet bytecode against the port and classifies every difference.";
const text = (html: string): string => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

describe("home intro", () => {
  const html = renderToStaticMarkup(<Home />);
  it("has one h1, the intro sentence, the steps line and the séance link", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain(`>${SENTENCE}</p>`);
    expect(text(html)).toContain("I Autopsy → II Resurrection → III Séance");
    expect(html).toMatch(/<a [^>]*href="\/graveyard\/bec#seance"[^>]*>Hold a séance on BEC /);
    expect(text(html)).toContain("Hold a séance on BEC →");
  });
  it("puts the intro before the cards", () => {
    expect(html.indexOf(SENTENCE)).toBeLessThan(html.indexOf('role="note"'));
  });
});
