function closesQuote(text: string, index: number, quote: string): boolean {
  if (text[index] !== quote) return false;
  if (quote === "'") return text[index + 1] !== "'";
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 0;
}

const quotedPrefix = /^(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^']|'')*'(?!'))/;
const doubleQuoteEscapes: Record<string, string> = {
  '"': '"', "\\": "\\", "/": "/", n: "\n", t: "\t", r: "\r", "0": "\0",
};

function decodeQuotedScalar(text: string): string | undefined {
  if (text.match(quotedPrefix)?.[0] !== text) return undefined;
  const body = text.slice(1, -1);
  if (text[0] === "'") return body.replace(/''/g, "'");
  return body.replace(/\\(u[\da-fA-F]{4}|x[\da-fA-F]{2}|["\\/ntr0])/g, (_, escape: string) =>
    escape.length === 1 ? doubleQuoteEscapes[escape] : String.fromCharCode(parseInt(escape.slice(1), 16)));
}

function mappingSeparator(text: string, listItem = false): number {
  const trimmed = text.trimStart();
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quoted = trimmed.match(quotedPrefix)?.[0];
    const separator = quoted && trimmed.slice(quoted.length).match(/^\s*:/);
    if (quoted && separator) return text.length - trimmed.length + quoted.length + separator[0].length - 1;
    if (listItem) return -1;
  }
  return listItem ? text.search(/:(?=\s|$)/) : text.indexOf(":");
}

function splitInlineArray(text: string): string[] {
  const items: string[] = [];
  let quote: string | undefined;
  let start = 0;
  let itemStarted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (closesQuote(text, i, quote)) quote = undefined;
      else if (quote === "'" && char === "'" && text[i + 1] === "'") i++;
    } else if (char === ",") {
      items.push(text.slice(start, i));
      start = i + 1;
      itemStarted = false;
    } else if (!itemStarted && !/\s/.test(char)) {
      itemStarted = true;
      if (char === '"' || char === "'") quote = char;
    }
  }
  items.push(text.slice(start));
  return items;
}

function stripComments(lines: string[]): string[] {
  const result: string[] = [];
  let flowDepth = 0;
  let quote: '"' | "'" | null = null;
  let flowItem: "start" | "scalar" = "start";

  for (const line of lines) {
    if (quote === null && line.trim().startsWith("#")) continue;

    let output = line;
    let scalarStart = true;
    let colonSeen = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote !== null) {
        if (closesQuote(line, i, quote)) {
          quote = null;
          if (flowDepth > 0) flowItem = "scalar";
        } else if (quote === "'" && char === "'" && line[i + 1] === "'") {
          i++;
        }
        continue;
      }

      if (char === "#" && /[ \t]/.test(line[i - 1] ?? "")) {
        output = line.slice(0, i).trimEnd();
        break;
      }
      if (char === " " || char === "\t") continue;

      if (flowDepth > 0) {
        if (char === ",") {
          flowItem = "start";
        } else if (char === "]") {
          flowDepth--;
          flowItem = "scalar";
          scalarStart = false;
          if (flowDepth === 0) colonSeen = true;
        } else if (char === "[" && flowItem === "start") {
          flowDepth++;
        } else if ((char === '"' || char === "'") && flowItem === "start") {
          quote = char;
        } else {
          flowItem = "scalar";
        }
        continue;
      }

      if (char === ":" && !colonSeen) {
        colonSeen = true;
        scalarStart = true;
      } else if (scalarStart && char === "-" && line[i + 1] === " ") {
        i++;
      } else if (scalarStart && char === "[") {
        flowDepth = 1;
        flowItem = "start";
        scalarStart = false;
      } else {
        if (scalarStart && (char === '"' || char === "'")) quote = char;
        scalarStart = false;
      }
    }

    if (flowDepth === 0) quote = null;
    result.push(output);
  }
  return result;
}

/**
 * parseYAML: A minimal YAML parser based on indentation.
 *
 * - Supports nested objects and arrays.
 * - Handles inline arrays (`[a, b, c]`), multi-line arrays, booleans, numbers, and ISO date strings.
 * - Full-line comments and inline comments (` #` outside quotes) are ignored.
 * - Does not support advanced YAML features (anchors, multi-docs, etc.).
 *
 * @param rawContent - Raw YAML string content.
 * @returns Parsed JavaScript object or array.
 */
export function parseYAML({ rawContent }: { rawContent: string }): any {
  const lines = stripComments(rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n"));
  let idx = 0;

  // Skip leading blank lines and document markers.
  while (
    idx < lines.length &&
    (!lines[idx].trim() || lines[idx].trim() === "---")
  ) {
    idx++;
  }

  // Root-level array
  if (lines[idx] && lines[idx].trim().startsWith("- ")) {
    return parseArrayBlock(lines[idx].match(/^\s*/)![0].length);
  }

  function parseBlock(indent = 0): Record<string, any> {
    const result: Record<string, any> = {};

    while (idx < lines.length) {
      const line = lines[idx];
      if (!line.trim()) {
        idx++;
        continue;
      }

      const currentIndent = line.match(/^\s*/)![0].length;
      if (currentIndent < indent) break;

      idx++;
      if (line.trim().startsWith("- ")) continue;
      const separator = mappingSeparator(line);
      if (separator !== -1) parseMapping(result, line, currentIndent, separator);
    }

    return result;
  }

  function parseMapping(
    result: Record<string, any>, line: string, indent: number, separator: number
  ): void {
    const rawKey = line.slice(0, separator).trim();
    const quotedKey = decodeQuotedScalar(rawKey);
    const key = quotedKey ?? rawKey;
    if (quotedKey === "__proto__") {
      Object.defineProperty(result, key, { value: undefined, writable: true, enumerable: true, configurable: true });
    }
    let value = line.slice(separator + 1).trim();

    if (value.startsWith("[") && !value.endsWith("]")) {
      value = readInlineArray([value]);
    }

    let nextIdx = idx;
    while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++;
    const nextLine = lines[nextIdx];
    const nextIndent = nextLine?.match(/^\s*/)![0].length ?? -1;

    if ((value === "" || /^&\S+$/.test(value)) &&
        nextIndent >= indent && nextLine.trim().startsWith("- ")) {
      const minIndent = nextIndent === indent ? indent : indent + 1;
      result[key] = parseArrayBlock(minIndent);
    } else if (value === "" && nextIndent > indent && nextLine.trim().startsWith("[")) {
      result[key] = parseValue(readInlineArray([]));
    } else if (nextIndent > indent) {
      const child = parseBlock(nextIndent);
      result[key] = Object.keys(child).length ? child : parseValue(value);
    } else {
      result[key] = parseValue(value);
    }
  }

  function readInlineArray(parts: string[]): string {
    while (idx < lines.length) {
      const line = lines[idx++].trim();
      parts.push(line);
      if (line.endsWith("]")) break;
    }
    return parts.join("\n").trim();
  }

  function parseArrayBlock(minIndent: number): any[] {
    const arr: any[] = [];
    while (idx < lines.length) {
      const line = lines[idx];
      if (!line.trim()) {
        idx++;
        continue;
      }

      const marker = line.match(/^(\s*)- +/);
      if (!marker || marker[1].length < minIndent) break;

      idx++;
      const itemLine = line.slice(marker[0].length).trim();
      const separator = itemLine.startsWith("[") && itemLine.endsWith("]")
        ? -1
        : mappingSeparator(itemLine, true);
      if (separator === -1) {
        arr.push(parseValue(itemLine));
      } else {
        const obj: Record<string, any> = {};
        parseMapping(obj, itemLine, marker[0].length, separator);
        arr.push({ ...obj, ...parseBlock(marker[1].length + 2) });
      }
    }
    return arr;
  }

  function parseValue(val: string): any {
    const quoted = decodeQuotedScalar(val);
    if (quoted !== undefined) return quoted;

    if (val === "true") return true;
    if (val === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(val)) return Number(val);

    if (val.startsWith("[") && val.endsWith("]")) {
      return splitInlineArray(val.slice(1, -1))
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => decodeQuotedScalar(item.replace(/\n+/g, " ")) ??
          (val.includes("\n") ? item.replace(/\s+/g, " ") : item));
    }

    if (val === 'null') return null;

    if (val === '') return undefined;

    return val;
  }

  const parsed = parseBlock(0);
  return parsed;
}
