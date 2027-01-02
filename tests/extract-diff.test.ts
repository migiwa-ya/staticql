import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { extractDiff } from "../src/diff/extractDiff.js";
import type { DiffLine, DiffProvider } from "../src/diff/providers/index.js";
import type { StaticQLConfig } from "../src/index.js";
import { SourceConfigResolver } from "../src/SourceConfigResolver.js";

class InMemoryDiffProvider implements DiffProvider {
  constructor(
    private readonly lines: DiffLine[],
    private readonly contents: Map<string, string>
  ) {}

  async diffLines(): Promise<DiffLine[]> {
    return this.lines;
  }

  async gitShow(rev: string, filePath: string): Promise<string> {
    const key = `${rev}:${filePath}`;
    const text = this.contents.get(key);
    if (text === undefined) throw new Error(`Missing fixture: ${key}`);
    return text;
  }
}

function diff(
  status: DiffLine["status"],
  filePath: string,
  pattern: string,
  type: string,
  head?: string,
  base?: string
) {
  const config: StaticQLConfig = {
    sources: {
      pages: {
        type,
        pattern,
        schema: { type: "object" },
        index: { title: {} },
      },
    },
  };
  const contents = new Map<string, string>();
  if (head !== undefined) contents.set(`head:${filePath}`, head);
  if (base !== undefined) contents.set(`base:${filePath}`, base);
  return extractDiff({
    baseRef: "base",
    headRef: "head",
    baseDir: "",
    config,
    diffProvider: new InMemoryDiffProvider([{ status, path: filePath }], contents),
  });
}

function entry(status: DiffLine["status"], slug: string, title: string) {
  return { status, source: "pages", slug, fields: { title: [title], slug } };
}

function modifiedEntry(slug: string, title: string, oldTitle: string) {
  return {
    ...entry("M", slug, title),
    oldFields: { title: [oldTitle], slug },
  };
}

function markdown(slug: string, title: string) {
  return `---\nslug: ${slug}\ntitle: ${title}\n---\nBody`;
}

describe("extractDiff slug consistency (#59)", () => {
  test("(a) overrides an added Markdown slug with the path slug", async () => {
    expect(await diff("A", "content/x.md", "content/*.md", "markdown", markdown("custom", "Title")))
      .toEqual([entry("A", "x", "Title")]);
  });

  test("(b) uses the file name for a single-file source", async () => {
    expect(await diff("A", "content/about.md", "content/about.md", "markdown", markdown("custom", "About")))
      .toEqual([entry("A", "about", "About")]);
  });

  test("(c) overrides the base slug of a deleted record", async () => {
    expect(await diff("D", "content/x.md", "content/*.md", "markdown", undefined, markdown("custom", "Title")))
      .toEqual([entry("D", "x", "Title")]);
  });

  test("(d) emits one modification when base and head slugs differ", async () => {
    expect(await diff("M", "content/x.md", "content/*.md", "markdown", markdown("new", "B"), markdown("old", "A")))
      .toEqual([modifiedEntry("x", "B", "A")]);
  });

  test("(e) overrides the slug of a single YAML object", async () => {
    expect(await diff("A", "data/y.yaml", "data/*.yaml", "yaml", "slug: custom\ntitle: YAML"))
      .toEqual([entry("A", "y", "YAML")]);
  });

  test("(f) preserves each record slug in a YAML array", async () => {
    expect(await diff("A", "data/list.yaml", "data/*.yaml", "yaml", "- slug: a\n  title: A\n- slug: b\n  title: B"))
      .toEqual([entry("A", "a", "A"), entry("A", "b", "B")]);
  });

  test("(g) derives the slug for Markdown without an explicit slug", async () => {
    expect(await diff("A", "content/x.md", "content/*.md", "markdown", "---\ntitle: Title\n---\nBody"))
      .toEqual([entry("A", "x", "Title")]);
  });

  test("(h) emits only the modified record of a YAML array", async () => {
    expect(await diff("M", "data/list.yaml", "data/*.yaml", "yaml",
      "- slug: a\n  title: A2\n- slug: b\n  title: B",
      "- slug: a\n  title: A\n- slug: b\n  title: B"))
      .toEqual([modifiedEntry("a", "A2", "A")]);
  });

  test("(i) emits nothing when only the explicit Markdown slug changes", async () => {
    expect(await diff("M", "content/x.md", "content/*.md", "markdown", markdown("new", "Title"), markdown("old", "Title")))
      .toEqual([]);
  });
});

describe("extractDiff relation-derived fields (#69)", () => {
  test("emits a target modification when only a related indexed field changes", async () => {
    const filePath = "t/a.md";
    const oldText = "---\nslug: a\nname: old\n---\n";
    const newText = "---\nslug: a\nname: updated\n---\n";
    const config: StaticQLConfig = {
      sources: {
        s: {
          type: "markdown",
          pattern: "s/*.md",
          schema: { type: "object" },
          index: { "r.name": {} },
          relations: {
            r: { type: "hasMany", to: "t", localKey: "rel", foreignKey: "slug" },
          },
        },
        t: {
          type: "markdown",
          pattern: "t/*.md",
          schema: { type: "object" },
          index: {},
        },
      },
    };
    const result = await extractDiff({
      baseRef: "base",
      headRef: "head",
      baseDir: "",
      config,
      diffProvider: new InMemoryDiffProvider(
        [{ status: "M", path: filePath }],
        new Map([[`head:${filePath}`, newText], [`base:${filePath}`, oldText]])
      ),
    });

    expect(result).toEqual([{
      status: "M",
      source: "t",
      slug: "a",
      fields: { slug: "a", name: ["updated"] },
      oldFields: { slug: "a", name: ["old"] },
    }]);
  });
});

test.each([
  ["p/*.md", "p/sub/x.md", "sub--x"],
  ["p/**/*.md", "p/x.md", "x"],
  ["p/**/*.md", "p/sub/x.md", "sub--x"],
  ["p/*/part*.md", "p/sub/deep/part-one/x.md", "sub--deep--part-one--x"],
  ["p/exact.md", "p/exact.md", "exact"],
  ["p/exact.md", "p/sub/exact.md", ""],
  ["p/*.md", "p/sub/x.txt", ""],
])("S3 extractDiff matches the source listing for %s and %s", async (pattern, filePath, slug) => {
  const listed = SourceConfigResolver.sourceFilePatternTest(pattern, filePath);
  expect(listed).toBe(Boolean(slug));
  expect(await diff("A", filePath, pattern, "markdown", markdown("custom", "Title")))
    .toEqual(listed ? [entry("A", slug, "Title")] : []);
});

test.each(["docs/*.md", "docs/**/*.md"])("emits all overlapping sources in either definition order for %s", async (pattern) => {
  const path = "docs/blog/post.md";
  const docs = { type: "markdown", pattern, schema: {}, index: { title: {} } };
  const blog = { ...docs, pattern: "docs/blog/*.md" };
  const provider = new InMemoryDiffProvider(
    [{ status: "M", path }],
    new Map([
      [`head:${path}`, markdown("ignored", "New")],
      [`base:${path}`, markdown("ignored", "Old")],
    ])
  );
  const expected = [
    { ...modifiedEntry("post", "New", "Old"), source: "blog" },
    { ...modifiedEntry("blog--post", "New", "Old"), source: "docs" },
  ];

  for (const sources of [{ docs, blog }, { blog, docs }]) {
    const result = await extractDiff({
      baseRef: "base", headRef: "head", baseDir: "", config: { sources }, diffProvider: provider,
    });
    expect(result.sort((a, b) => a.source.localeCompare(b.source))).toEqual(expected);
  }
});

test("uses the declared Markdown parser for MDX changes", async () => {
  expect(await diff("M", "content/x.mdx", "content/*.mdx", "markdown",
    markdown("ignored", "New"), markdown("ignored", "Old")))
    .toEqual([modifiedEntry("x", "New", "Old")]);
});

test.each(["content", "./content", "content/", "site/../content"])(
  "strips repository path prefixes on directory boundaries for baseDir %s",
  async (baseDir) => {
    const filePath = "content/p/a.md";
    const provider = new InMemoryDiffProvider(
      [{ status: "M", path: filePath }, { status: "A", path: "content2/p/b.md" }],
      new Map([
        [`head:${filePath}`, markdown("a", "New")],
        [`base:${filePath}`, markdown("a", "Old")],
      ])
    );

    await expect(extractDiff({
      baseRef: "base", headRef: "head", baseDir, diffProvider: provider,
      config: { sources: { pages: { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } } } },
    })).resolves.toEqual([modifiedEntry("a", "New", "Old")]);
  }
);

test("emits only the Markdown modification that becomes empty with unchanged index fields", async () => {
  const revisions = [
    ["p/body.md", "Original body", "Revised body"],
    ["p/emptied.md", "Original body", ""],
    ["p/already-empty.md", "", ""],
    ["data/emptied.yaml", "summary: Original", ""],
  ];
  const provider = new InMemoryDiffProvider(
    revisions.map(([path]) => ({ status: "M", path })),
    new Map(revisions.flatMap(([path, base, head]) => [[`base:${path}`, base], [`head:${path}`, head]]))
  );

  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir: "", diffProvider: provider,
    config: { sources: {
      pages: { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } },
      data: { type: "yaml", pattern: "data/*.yaml", schema: {}, index: { title: {} } },
    } },
  })).resolves.toEqual([{
    status: "M", source: "pages", slug: "emptied",
    fields: { title: [], slug: "emptied" },
    oldFields: { title: [], slug: "emptied" },
  }]);
});

test.each([["A", "head"], ["D", "base"]] as const)(
  "reads exactly one %s revision from %s",
  async (status, ref) => {
    const filePath = "p/a.md";
    const gitShow = vi.fn(async () => markdown("ignored", "Title"));
    await extractDiff({
      baseRef: "base", headRef: "head", baseDir: "", diffProvider: {
        async diffLines() { return [{ status, path: filePath }]; },
        gitShow,
      },
      config: { sources: { pages: { type: "markdown", pattern: "p/*.md", schema: {} } } },
    });

    expect(gitShow).toHaveBeenCalledExactlyOnceWith(ref, filePath);
  }
);

test("matches an absolute path from a custom diff provider relative to baseDir", async () => {
  const baseDir = resolve("site");
  const filePath = resolve(baseDir, "p/sub/a.md");
  const provider = new InMemoryDiffProvider(
    [{ status: "M", path: filePath }],
    new Map([
      [`head:${filePath}`, markdown("ignored", "New")],
      [`base:${filePath}`, markdown("ignored", "Old")],
    ])
  );

  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir, diffProvider: provider,
    config: { sources: { pages: { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } } } },
  })).resolves.toEqual([modifiedEntry("sub--a", "New", "Old")]);
});
