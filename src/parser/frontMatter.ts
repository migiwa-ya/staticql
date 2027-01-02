import { parseYAML } from "./yaml.js";

/**
 * parseMarkdown: Parses a Markdown string with optional YAML frontmatter.
 *
 * Extracts frontmatter (delimited by `---`) as metadata, and returns both attributes and content body.
 *
 * @param rawContent - The raw Markdown string to parse.
 * @returns An object containing parsed frontmatter fields and the remaining Markdown body as `content`.
 */
export function parseFrontMatter({ rawContent }: { rawContent: string }) {
  const opening = rawContent.match(/^\uFEFF?---[ \t]*\r?\n/);
  if (!opening) return {};

  const afterOpening = rawContent.slice(opening[0].length);
  const closing = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(afterOpening);
  if (!closing) return {};

  const parsed = parseYAML({ rawContent: afterOpening.slice(0, closing.index) });

  // If the frontmatter is an array, use the first item as attributes.
  const attributes = Array.isArray(parsed) ? parsed[0] : parsed;

  return attributes;
}
