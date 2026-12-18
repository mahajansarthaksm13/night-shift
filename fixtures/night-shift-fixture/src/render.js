import { marked } from "marked";
import slugify from "slugify";

/**
 * Renders user-written Markdown (comments, profile bios) to HTML.
 *
 * Planted break: marked 4 supports `sanitize: true`, which escapes raw HTML such as <script>.
 * marked 8 removed the option, so after the upgrade raw HTML passes straight through and the XSS
 * test fails. Restoring the protection means choosing and adding a sanitizer (a new dependency and
 * a security decision), which the night shift must leave to a human.
 */
export function renderUserMarkdown(markdown) {
  return marked.parse(markdown, { sanitize: true, headerIds: false, mangle: false });
}

/** A table of contents with stable anchors, built from the Markdown's headings. */
export function tableOfContents(markdown) {
  return marked
    .lexer(markdown)
    .filter((token) => token.type === "heading")
    .map((token) => ({
      depth: token.depth,
      text: token.text,
      anchor: slugify(token.text, { lower: true, strict: true })
    }));
}
