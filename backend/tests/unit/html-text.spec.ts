import { describe, expect, it } from "vitest";
import { extractHtmlTitle, htmlToText } from "../../src/modules/files/ingestion/website/html-text.js";

/**
 * Readable text out of a crawled page.
 *
 * This is an extractor, not a sanitizer -- its output is embedded and shown as plain text,
 * never rendered. What matters here is that prose survives, that machinery does not, and that
 * malformed input fails in the direction of keeping text rather than losing the page.
 */

describe("what must not survive extraction", () => {
  it("drops script and style CONTENT, not just their tags", () => {
    // Flattening the tags would leave minified JavaScript in the Knowledge Base, which matches
    // nothing a person would ask and dilutes every embedding on the page.
    const text = htmlToText(`
      <html><head><style>.a{color:red}</style></head>
      <body><script>var secret = "alert";</script><p>Real prose.</p></body></html>
    `);
    expect(text).toBe("Real prose.");
  });

  it("drops navigation, header, footer and aside", () => {
    // Boilerplate repeats on every page of a site. Left in, it pushes every page's embedding
    // toward the same point, so the best match for a question becomes whichever page had the
    // least real content.
    const text = htmlToText(`
      <body>
        <nav>Home Products Pricing Contact</nav>
        <header>Acme Corporation</header>
        <main><p>Refunds are issued within 30 days.</p></main>
        <aside>Related links</aside>
        <footer>Copyright 2026</footer>
      </body>
    `);
    expect(text).toBe("Refunds are issued within 30 days.");
  });

  it("removes comments before anything else", () => {
    // A commented-out block can contain unbalanced tags that would otherwise confuse every
    // pattern after it.
    expect(htmlToText("<p>Before</p><!-- <div>hidden<p> --><p>After</p>")).toBe("Before\n\nAfter");
  });
});

describe("what must survive it", () => {
  it("keeps block structure so sentences do not run together", () => {
    // A BLANK line between blocks, not a single newline. That is deliberate rather than
    // incidental: the chunker prefers paragraph boundaries when it splits, so preserving them
    // is what keeps a chunk from starting mid-thought.
    const text = htmlToText("<h1>Shipping</h1><p>Standard is 3 days.</p><p>Express is 1 day.</p>");
    expect(text).toBe("Shipping\n\nStandard is 3 days.\n\nExpress is 1 day.");
  });

  it("joins words across inline tags rather than gluing them", () => {
    expect(htmlToText("<p>A <b>bold</b> claim</p>")).toBe("A bold claim");
  });

  it("keeps list items on their own lines", () => {
    expect(htmlToText("<ul><li>First</li><li>Second</li></ul>")).toBe("First\n\nSecond");
  });

  it("decodes the entities a page actually uses", () => {
    expect(htmlToText("<p>Tom &amp; Jerry &mdash; 5 &lt; 10 &nbsp;end</p>"))
      .toBe("Tom & Jerry — 5 < 10 end");
    expect(htmlToText("<p>&#65;&#x42;</p>")).toBe("AB");
  });

  it("leaves a malformed entity as written rather than inventing a character", () => {
    // A replacement character would read as real content in the middle of a sentence.
    expect(htmlToText("<p>&#xZZZZ; &notanentity; &#99999999999;</p>"))
      .toBe("&#xZZZZ; &notanentity; &#99999999999;");
  });

  it("collapses whitespace without collapsing paragraphs", () => {
    // Four blank lines and one blank line mean the same thing, so both collapse to one.
    expect(htmlToText("<p>One</p>\n\n\n\n<p>Two</p>")).toBe("One\n\nTwo");
    expect(htmlToText("<p>spaced     out</p>")).toBe("spaced out");
  });
});

describe("failing in the safe direction", () => {
  it("keeps content when a dropped tag is never closed", () => {
    // An unclosed <nav> should not swallow the rest of the document. Losing a whole page to a
    // malformed tag is worse than keeping some navigation text.
    const text = htmlToText("<nav>Menu<p>The actual answer is 42.</p>");
    expect(text).toContain("The actual answer is 42.");
  });

  it("handles a page with no markup at all", () => {
    expect(htmlToText("Just plain text.")).toBe("Just plain text.");
  });

  it("returns empty for a page with nothing readable", () => {
    expect(htmlToText("<html><head><script>x()</script></head><body></body></html>")).toBe("");
  });
});

describe("the page title", () => {
  it("is extracted and normalised", () => {
    expect(extractHtmlTitle("<title>  Refund\n  Policy </title>")).toBe("Refund Policy");
    expect(extractHtmlTitle("<TITLE>Caps</TITLE>")).toBe("Caps");
    expect(extractHtmlTitle("<title>Tom &amp; Jerry</title>")).toBe("Tom & Jerry");
  });

  it("is absent rather than empty when the page has none", () => {
    expect(extractHtmlTitle("<html><body>No title</body></html>")).toBeUndefined();
    expect(extractHtmlTitle("<title>   </title>")).toBeUndefined();
  });

  it("is bounded, so a hostile title cannot dominate the document", () => {
    expect(extractHtmlTitle(`<title>${"x".repeat(5000)}</title>`)!.length).toBe(300);
  });
});
