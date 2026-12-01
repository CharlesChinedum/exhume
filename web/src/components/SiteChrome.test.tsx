import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FOOTER_HONESTY_NOTE, SiteFooter, healthzUrl } from "./SiteFooter.tsx";
import { SiteHeader } from "./SiteHeader.tsx";

describe("SiteHeader", () => {
  const markup = renderToStaticMarkup(<SiteHeader />);
  it("has a home link named 'Exhume, home', the tagline, and no heading", () => {
    expect(markup).toMatch(/<a href="\/"[^>]*aria-label="Exhume, home"/);
    expect(markup).toContain("Dead contracts, raised and questioned.");
    expect(markup).not.toMatch(/<h[1-6][\s>]/);
  });
});

describe("SiteFooter", () => {
  it("renders the one-line honesty note and both links", () => {
    const markup = renderToStaticMarkup(
      <SiteFooter repoUrl="https://github.com/o/r" workerBaseUrl="https://w.example.dev/" />,
    );
    expect(markup).toContain(FOOTER_HONESTY_NOTE);
    expect(markup).toContain('href="https://github.com/o/r"');
    expect(markup).toContain('href="https://w.example.dev/healthz"');
  });

  it("omits the health link without a worker URL and the repo link without a repo URL", () => {
    const markup = renderToStaticMarkup(<SiteFooter />);
    expect(markup).not.toContain("<a ");
    expect(markup).toContain(FOOTER_HONESTY_NOTE);
    expect(healthzUrl(undefined)).toBeUndefined();
  });
});
