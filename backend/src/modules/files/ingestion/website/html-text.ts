/**
 * Readable text out of an HTML page.
 *
 * ## This is an EXTRACTOR, not a sanitizer
 *
 * Its output is embedded and shown as plain text. It is never rendered as HTML, never
 * interpolated into a template, and never returned as a document a browser will parse. That is
 * what makes a small hand-written extractor acceptable here where it would not be for
 * rendering: the worst outcome of imperfect parsing is untidy text, not script execution.
 *
 * Written without a dependency deliberately. A full HTML tree parser is a large amount of
 * third-party surface, and the repository has already had one supply-chain advisory to deal
 * with; extracting text needs a fraction of what a parser provides.
 *
 * ## What it removes, and why
 *
 * `script` and `style` contents are dropped rather than flattened -- a page's JavaScript is not
 * prose, and embedding it would fill a Knowledge Base with minified noise that matches nothing
 * a person would ask. `nav`, `header`, `footer` and `aside` are dropped for the same reason at
 * the other end: crawled sites carry the same navigation on every page, and leaving it in makes
 * every page look alike to a vector search.
 */

/** Elements whose CONTENT is not prose and must not survive extraction. */
const DROPPED_CONTENT = ["script", "style", "noscript", "template", "svg", "canvas", "iframe"];

/**
 * Elements that repeat on every page of a site.
 *
 * Dropped because boilerplate appearing in every chunk is worse than useless in a vector
 * index: it pushes every page's embedding toward the same point, so the nearest match to a
 * question becomes whichever page happened to have the least real content.
 */
const DROPPED_BOILERPLATE = ["nav", "header", "footer", "aside"];

/** Elements after which a line break belongs, so sentences do not run together. */
const BLOCK_ELEMENTS = [
  "p", "div", "section", "article", "main", "br", "hr", "li", "tr", "td", "th",
  "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figcaption", "dt", "dd",
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…",
  mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const codePoint = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      // Bounded and validated: a malformed or out-of-range reference is left as written rather
      // than turned into a replacement character that would read as real content.
      if (!Number.isInteger(codePoint) || codePoint < 1 || codePoint > 0x10ffff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** The page title, when it has one. Used as the document's heading, not as content. */
export function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) return undefined;
  const title = decodeEntities(match[1]).replace(/\s+/g, " ").trim();
  return title.length > 0 ? title.slice(0, 300) : undefined;
}

export function htmlToText(html: string): string {
  let text = html;

  // Comments first: a commented-out block can contain anything, including unbalanced tags that
  // would otherwise confuse every pattern below.
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, " ");

  for (const tag of [...DROPPED_CONTENT, ...DROPPED_BOILERPLATE]) {
    // Non-greedy, case-insensitive, and tolerant of attributes. An unclosed tag simply fails to
    // match and its content survives as text, which is the safe direction to fail in.
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), " ");
    // Self-closing or unclosed forms of the same tag.
    text = text.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), " ");
  }

  // A newline where a block ended, so a heading does not fuse with the paragraph under it.
  for (const tag of BLOCK_ELEMENTS) {
    text = text.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi"), "\n");
  }

  // Everything else is an inline tag; removing it joins the words around it.
  text = text.replace(/<[^>]*>/g, "");
  text = decodeEntities(text);

  return text
    // Normalise line endings before collapsing, so \r\n does not survive as a blank line.
    .replace(/\r\n?/g, "\n")
    // Runs of spaces and tabs collapse; newlines are preserved as structure.
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    // Three or more blank lines carry no more meaning than one.
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
