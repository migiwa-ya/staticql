import { parseJSON } from "../src/parser/json.js";
import { describe, test, expect } from "vitest";
import { parseYAML } from "../src/parser/yaml.js";
import { parseFrontMatter } from "../src/parser/frontMatter.js";

describe("parseYAML", () => {
  describe("blank lines (#46)", () => {
    test.each([
      {
        name: "M1: before a nested list of objects",
        rawContent: "requires:\n\n  - to: A\n    why: x",
        expected: { requires: [{ to: "A", why: "x" }] },
      },
      {
        name: "M2: before a nested map",
        rawContent: "meta:\n\n  author: x\n  year: 1",
        expected: { meta: { author: "x", year: 1 } },
      },
      {
        name: "between list items",
        rawContent: "tags:\n  - a\n\n  - b",
        expected: { tags: ["a", "b"] },
      },
      {
        name: "whitespace-only lines with different indentation",
        rawContent: "meta:\n \n\t\n    \n  author: x",
        expected: { meta: { author: "x" } },
      },
      {
        name: "trailing blank lines",
        rawContent: "meta:\n  author: x\n\n   \n",
        expected: { meta: { author: "x" } },
      },
      {
        name: "before a multiline inline array",
        rawContent: "tags:\n\n  [a,\n  b]",
        expected: { tags: ["a", "b"] },
      },
      {
        name: "inside a multiline inline array starting on the key line",
        rawContent: "tags: [a,\n\n  b]",
        expected: { tags: ["a", "b"] },
      },
      {
        name: "inside a multiline inline array starting on the next line",
        rawContent: "tags:\n  [a,\n\n  b]",
        expected: { tags: ["a", "b"] },
      },
      {
        name: "before a key at the same indentation",
        rawContent: "a:\n\n\nb: 1",
        expected: { a: undefined, b: 1 },
      },
      {
        name: "before a key at a shallower indentation",
        rawContent: "p:\n  q:\n\n\nr: 1",
        expected: { p: { q: undefined }, r: 1 },
      },
    ])("$name", ({ rawContent, expected }) => {
      const withoutBlankLines = rawContent
        .split("\n")
        .filter((line) => line.trim() !== "")
        .join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual(expected);
      expect(result).toEqual(parseYAML({ rawContent: withoutBlankLines }));
    });
  });
  describe("basic key-value", () => {
    test("simple string value", () => {
      const result = parseYAML({ rawContent: "name: foo" });
      expect(result).toEqual({ name: "foo" });
    });

    test("number value", () => {
      const result = parseYAML({ rawContent: "count: 42" });
      expect(result).toEqual({ count: 42 });
    });

    test("float value", () => {
      const result = parseYAML({ rawContent: "price: 3.14" });
      expect(result).toEqual({ price: 3.14 });
    });

    test("boolean true", () => {
      const result = parseYAML({ rawContent: "active: true" });
      expect(result).toEqual({ active: true });
    });

    test("boolean false", () => {
      const result = parseYAML({ rawContent: "active: false" });
      expect(result).toEqual({ active: false });
    });

    test("null value", () => {
      const result = parseYAML({ rawContent: "value: null" });
      expect(result).toEqual({ value: null });
    });
  });

  describe("values with colons (URL safety)", () => {
    test("URL value", () => {
      const result = parseYAML({ rawContent: "url: https://example.com/path" });
      expect(result).toEqual({ url: "https://example.com/path" });
    });

    test("time value", () => {
      const result = parseYAML({ rawContent: "time: 12:30:00" });
      expect(result).toEqual({ time: "12:30:00" });
    });

    test("multiple colons in value", () => {
      const result = parseYAML({ rawContent: "desc: a:b:c" });
      expect(result).toEqual({ desc: "a:b:c" });
    });
  });

  describe("nested objects", () => {
    test("two-level nesting", () => {
      const rawContent = [
        "parent:",
        "  child: value",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({ parent: { child: "value" } });
    });
  });

  describe("arrays", () => {
    test("inline array", () => {
      const result = parseYAML({ rawContent: "tags: [a, b, c]" });
      expect(result).toEqual({ tags: ["a", "b", "c"] });
    });

    test("block array", () => {
      const rawContent = [
        "items:",
        "  - first",
        "  - second",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({ items: ["first", "second"] });
    });

    test("array of objects", () => {
      const rawContent = [
        "items:",
        "  - name: A",
        "    value: 1",
        "  - name: B",
        "    value: 2",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({
        items: [
          { name: "A", value: 1 },
          { name: "B", value: 2 },
        ],
      });
    });
  });

  describe("array items with URLs", () => {
    test("array of objects containing URL values", () => {
      const rawContent = [
        "links:",
        "  - url: https://example.com",
        "    title: Example",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({
        links: [{ url: "https://example.com", title: "Example" }],
      });
    });
  });

  describe("comments and blank lines", () => {
    test("M1: inline annotations do not become part of an ID", () => {
      const rawContent = [
        "requires:",
        "  - to: AXS-SPC-004          # Place Familiarity",
        "    why: テスト",
      ].join("\n");
      expect(parseYAML({ rawContent })).toEqual({
        requires: [{ to: "AXS-SPC-004", why: "テスト" }],
      });
    });

    test("M2: a comment before a list item preserves the array", () => {
      const rawContent = [
        "requires:",
        "  # Place Familiarity",
        "  - to: AXS-SPC-004",
        "    why: テスト",
      ].join("\n");
      expect(parseYAML({ rawContent })).toEqual({
        requires: [{ to: "AXS-SPC-004", why: "テスト" }],
      });
    });

    test.each([
      ["mapping string", "key: value # c", { key: "value" }],
      ["number", "count: 1 # c", { count: 1 }],
      ["boolean", "active: true # c", { active: true }],
      ["inline array", "tags: [a, b] # c", { tags: ["a", "b"] }],
      ["scalar list", "items:\n  - a # c", { items: ["a"] }],
      ["colon in list comment", "items:\n  - a # note: x", { items: ["a"] }],
      ["root scalar list", "- a # c", ["a"]],
      ["root object list", "- key: v # c", [{ key: "v" }]],
      ["tab before comment", "a: v\t# c", { a: "v" }],
      ["comment-only value", "color: #fff", { color: undefined }],
      ["quote inside plain value", 's: hello, "world # note', { s: 'hello, "world' }],
      ["apostrophe inside plain value", "s: it's # c", { s: "it's" }],
      ["flow continuation comment", "tags: [a, # c\n  b]", { tags: ["a", "b"] }],
      ["plain flow continuation", 'tags: [a\n  "b # c\n  d]', { tags: ['a "b d'] }],
      ["tab before quoted value", 'a:\t"x # y" # c', { a: "x # y" }],
      ["no space before quoted value", 'a:"x # y" # c', { a: "x # y" }],
      ["tab before list value", '- a:\t"x # y" # c', [{ a: "x # y" }]],
    ])("removes inline comments: %s", (_name, rawContent, expected) => {
      expect(parseYAML({ rawContent: rawContent as string })).toEqual(expected);
    });

    test.each([
      ["double quotes", 'a: "x # y"', { a: "x # y" }],
      ["single quotes and trailing comment", "b: 'p # q' # r", { b: "p # q" }],
      ["hash without preceding space", "a: a#b", { a: "a#b" }],
      ["URL fragment", "url: http://x/#frag", { url: "http://x/#frag" }],
      ["escaped double quote", String.raw`a: "x\" # y"`, { a: 'x" # y' }],
      ["even backslashes close quote", String.raw`a: "x\\" # y`, { a: "x\\" }],
      ["escaped single quote", "a: 'it''s # y'", { a: "it's # y" }],
      ["quoted comment-like continuation", 'tags: ["a\n  # b\n  c"]', { tags: ["a # b c"] }],
      ["quoted inline continuation", 'tags: ["a\n  b # c"]', { tags: ["a b # c"] }],
      ["tab after colon", 'a:\t"x # y"', { a: "x # y" }],
      ["no whitespace after colon", 'a:"x # y"', { a: "x # y" }],
      ["tab after list key", '- a:\t"x # y"', [{ a: "x # y" }]],
      ["new quoted flow element", 'tags: [a,\n  "b # c"]', { tags: ["a", "b # c"] }],
      ["after plain array", 'tags: [a]\nlabel: "x # y"', { tags: ["a"], label: "x # y" }],
      ["after plain array with comment", 'tags: [a]\nlabel: "x # y" # c', { tags: ["a"], label: "x # y" }],
      ["after quoted array", 'tags: ["a"]\nlabel: "x # y"', { tags: ["a"], label: "x # y" }],
      ["after quoted array with comment", 'tags: ["a"]\nlabel: "x # y" # c', { tags: ["a"], label: "x # y" }],
      ["after nested array", 'tags: [[a], b]\nlabel: "x # y" # c', { tags: ["[a]", "b"], label: "x # y" }],
    ])("preserves literal hashes: %s", (_name, rawContent, expected) => {
      expect(parseYAML({ rawContent: rawContent as string })).toEqual(expected);
    });

    test.each([
      {
        name: "before an object list",
        withComments: "requires:\n  # c\n  - to: AXS-SPC-004\n    why: テスト",
        withoutComments: "requires:\n  - to: AXS-SPC-004\n    why: テスト",
        expected: { requires: [{ to: "AXS-SPC-004", why: "テスト" }] },
      },
      {
        name: "between list items and keys",
        withComments: "items:\n  - name: A\n    # key comment\n    value: 1\n  # item comment\n  - name: B\n    value: 2",
        withoutComments: "items:\n  - name: A\n    value: 1\n  - name: B\n    value: 2",
        expected: { items: [{ name: "A", value: 1 }, { name: "B", value: 2 }] },
      },
      {
        name: "deeply nested list",
        withComments: "parent:\n  # c\n  child:\n    # c\n    items:\n      # c\n      - name: A\n        # c\n        value: 1",
        withoutComments: "parent:\n  child:\n    items:\n      - name: A\n        value: 1",
        expected: { parent: { child: { items: [{ name: "A", value: 1 }] } } },
      },
      {
        name: "root list",
        withComments: "# c\n- name: A\n# c\n- name: B\n# c",
        withoutComments: "- name: A\n- name: B",
        expected: [{ name: "A" }, { name: "B" }],
      },
      {
        name: "multiline inline array",
        withComments: "tags: [a,\n  # c\n  b]\n# c\nname: foo",
        withoutComments: "tags: [a,\n  b]\nname: foo",
        expected: { tags: ["a", "b"], name: "foo" },
      },
      {
        name: "inline array starting on the next line",
        withComments: "tags:\n  # c\n  [a,\n  # c\n  b]",
        withoutComments: "tags:\n  [a,\n  b]",
        expected: { tags: ["a", "b"] },
      },
    ])("comment lines preserve structure: $name", ({ withComments, withoutComments, expected }) => {
      const result = parseYAML({ rawContent: withComments });
      expect(result).toEqual(parseYAML({ rawContent: withoutComments }));
      expect(result).toEqual(expected);
    });

    test("preserves indentation on whitespace-only lines", () => {
      expect(parseYAML({ rawContent: "items:\n  \n  - first" })).toEqual({
        items: ["first"],
      });
    });

    test("lines starting with # are ignored", () => {
      const rawContent = [
        "# this is a comment",
        "name: foo",
        "# another comment",
        "count: 1",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({ name: "foo", count: 1 });
    });

    test("blank lines are skipped", () => {
      const rawContent = [
        "name: foo",
        "",
        "count: 1",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual({ name: "foo", count: 1 });
    });
  });

  describe("root-level array", () => {
    test("root-level array of objects", () => {
      const rawContent = [
        "- name: A",
        "- name: B",
      ].join("\n");
      const result = parseYAML({ rawContent });
      expect(result).toEqual([{ name: "A" }, { name: "B" }]);
    });
  });

  describe("empty value", () => {
    test("key with no value returns undefined", () => {
      const rawContent = "key:";
      const result = parseYAML({ rawContent });
      expect(result).toEqual({ key: undefined });
    });
  });
});

test("treats URL, time and quoted colon list items as scalars", () => {
  const items = ["https://example.com/a", "10:30", '"a: b"'];
  const expected = ["https://example.com/a", "10:30", "a: b"];
  expect(parseYAML({ rawContent: items.map((item) => "- " + item).join("\n") })).toEqual(expected);
  expect(parseYAML({ rawContent: "items:\n" + items.map((item) => "  - " + item).join("\n") })).toEqual({ items: expected });
});

test("reads same-indent arrays with sibling keys, comments and nested objects", () => {
  const rawContent = "title: A\ntags:\n\n# tags\n- a\n\n- b\nmeta:\n  items:\n  - name: N\n    tags:\n    - x\n    - y\n  count: 1\nend: B";
  expect(parseYAML({ rawContent })).toEqual({
    title: "A", tags: ["a", "b"], meta: { items: [{ name: "N", tags: ["x", "y"] }], count: 1 }, end: "B",
  });
  expect(parseYAML({ rawContent: "- tags:\n  - a\n  name: N\n- name: M" })).toEqual([{ tags: ["a"], name: "N" }, { name: "M" }]);
});

test("splits inline YAML arrays only at unquoted commas", () => {
  const rawContent = String.raw`tags: ["a, b", 'it''s, fine', "a\", b", c, 007]`;
  expect(parseYAML({ rawContent })).toEqual({ tags: ["a, b", "it's, fine", 'a", b', "c", "007"] });
});

test.each([
  ["BOM", "\uFEFF---\nname: A\n---\nbody", { name: "A" }],
  ["empty block", "---\n---\nname: Body\n---\n", {}],
  ["closing line suffix", "---\nname: A\n---title\nnext: B\n---\n", { name: "A" }],
  ["CRLF", "\uFEFF---\r\nname: A\r\n--- \t\r\nbody", { name: "A" }],
])("reads front matter with %s", (_name, rawContent, expected) => {
  expect(parseFrontMatter({ rawContent })).toEqual(expected);
});

test.each([
  ["opening whitespace across lines", "\uFEFF---\u3000\n \t\nname: A\n---\n", { name: "A" }],
  ["four closing hyphens", "---\nname: A\n----\nnext: B\n---\n", { name: "A" }],
  ["body on the closing line", "---\nname: A\n--- body\nnext: B\n---\n", { name: "A" }],
  ["full-width space on the closing line", "---\nname: A\n---\u3000\nnext: B\n---\n", { name: "A" }],
  ["an empty block with closing whitespace", "---\n---\u3000\nname: Body\n---\n", {}],
  ["a suffix immediately after the opening", "---\n---title\nname: A\n---\n", { name: "A" }],
  ["a suffixed CRLF closing line", "---\r\nname: A\r\n---body\r\n", { name: "A" }],
])("E2 reads front matter with %s", (_name, rawContent, expected) => {
  expect(parseFrontMatter({ rawContent })).toEqual(expected);
});

test.each([
  ["after a block marker", "desc: |\n  intro\n  - point\nnext: 1", { next: 1 }],
  ["after a text value", "a: text\n  - x\nb: 1", { a: "text", b: 1 }],
  ["at the same indentation as the keys", "a: 1\n- x\nb: 2", { a: 1, b: 2 }],
  ["after a more deeply indented list", "t:\n    - a\n  - b\nn: 1", { t: ["a", "b"], n: 1 }],
])("keeps later YAML keys after an unexpected list item %s", (_name, rawContent, expected) => {
  expect(parseYAML({ rawContent })).toMatchObject(expected);
});

test("E3 keeps an outer list item out of a nested list with shallower continuation", () => {
  const rawContent = "k1:\n  - name: N\n    tags:\n        - x\n      - y\n  - name: M";
  expect(parseYAML({ rawContent })).toEqual({ k1: [{ name: "N", tags: ["x", "y"] }, { name: "M" }] });
});

test("E3 accepts items at the key indentation only if the first item starts there", () => {
  expect(parseYAML({ rawContent: "t:\n    - a\n- b\nn: 1" })).toEqual({ t: ["a"], n: 1 });
  expect(parseYAML({ rawContent: "t:\n- a\n  - b\n- c\nn: 1" })).toEqual({ t: ["a", "b", "c"], n: 1 });
});

test("strips a leading BOM from YAML and JSON", () => {
  expect(parseYAML({ rawContent: "\uFEFFflat:\n- a" })).toEqual({ flat: ["a"] });
  expect(parseJSON({ rawContent: "\uFEFF{\"flat\":[\"a\"]}" })).toEqual({ flat: ["a"] });
});

test("skips an initial YAML document marker before a root array", () => {
  expect(parseYAML({ rawContent: "---\n- a\n- b" })).toEqual(["a", "b"]);
});

test.each([
  ["deeper item", "t:\n  - a\n   - b\n  - c", ["a", "b", "c"]],
  ["anchor", "t: &x\n  - a\n  - b", ["a", "b"]],
  ["nested marker", "t:\n  - - a\n    - b\n  - c", ["- a", "b", "c"]],
  ["nested object arrays", "t:\n  - name: A\n    tags:\n      - a\n      - b\n  - name: B", [{ name: "A", tags: ["a", "b"] }, { name: "B" }]],
])("reads YAML arrays with %s", (_name, rawContent, t) => {
  expect(parseYAML({ rawContent })).toEqual({ t });
});

test("S1 decodes quoted YAML keys and scalars in every position", () => {
  const rawContent = String.raw`"a # b: c": "\"\\\/\n\t\r\0\u0041\x42" # comment
single: 'it''s \n # :'
items:
  - "007"
  - 'true'
  - ""
  - "nested:key": 'value: #'
inline: ["007", 'true', "", ' it''s ', "x # y: z", say "hi", "open]
plain: say "hi"
unfinished: "open
number: 007
boolean: true
empty:`;
  expect(parseYAML({ rawContent })).toEqual({
    "a # b: c": "\"\\/\n\t\r\0AB",
    single: "it's \\n # :",
    items: ["007", "true", "", { "nested:key": "value: #" }],
    inline: ["007", "true", "", " it's ", "x # y: z", 'say "hi"', '"open'],
    plain: 'say "hi"',
    unfinished: '"open',
    number: 7,
    boolean: true,
    empty: undefined,
  });
});

test("S1 decodes quoted front matter without interpreting quoted types", () => {
  const rawContent = '---\n"a b": "true" # comment\ntags: ["", "a  b",\n  "c  d"]\n---\nbody';
  expect(parseFrontMatter({ rawContent })).toEqual({ "a b": "true", tags: ["", "a  b", "c  d"] });
});

test("S1 decodes inline arrays used as block list items", () => {
  expect(parseYAML({ rawContent: '- ["x: y # z", ""] # comment' })).toEqual([["x: y # z", ""]]);
});

test("S1 keeps a quoted __proto__ key as an own property", () => {
  expect(parseYAML({ rawContent: '"__proto__": "value"' })).toEqual({ ["__proto__"]: "value" });
  expect(parseYAML({ rawContent: '- name: test\n  "__proto__": "value"' }))
    .toEqual([{ name: "test", ["__proto__"]: "value" }]);
});

test("keeps all sequence items after a less-indented mapping key", () => {
  expect(parseYAML({ rawContent: "-  name: a\n  v: 1\n- name: b\n  v: 2\n" }))
    .toEqual([{ name: "a", v: 1 }, { name: "b", v: 2 }]);
});
