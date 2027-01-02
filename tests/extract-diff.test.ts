import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, expectTypeOf, test, vi } from "vitest";
import { extractDiff, type ExtractDiffOpts } from "../src/diff/extractDiff.js";
import { GitDiffProvider, GitHubDiffProvider } from "../src/diff/providers/index.js";
import type { DiffLine, DiffProvider } from "../src/diff/providers/index.js";
import { ConsoleLogger, defineStaticQL, type StaticQLConfig } from "../src/index.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { SourceConfigResolver, type SourceRecord } from "../src/SourceConfigResolver.js";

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

test("requires a string baseDir in ExtractDiffOpts", () => {
  expectTypeOf<Pick<ExtractDiffOpts, "baseDir">>().toEqualTypeOf<{ baseDir: string }>();
});

describe("extractDiff relative baseDir with an explicit Git provider", () => {
  test.each([
    ["outside the repo with site", "outside", "repo", "site", "site/g/a.md", "g/*.md"],
    ["outside the repo with .", "outside", "repo", ".", "site/g/a.md", "site/g/*.md"],
    ["outside the repo with baseDir omitted", "outside", "repo", undefined, "site/g/a.md", "site/g/*.md"],
    ["at the repo root", "repo", "repo", "site", "site/g/a.md", "g/*.md"],
    ["at the repo parent with .", ".", "repo", ".", "site/g/a.md", "site/g/*.md"],
    ["in scripts with baseDir omitted", "repo/scripts", "repo", undefined, "site/g/a.md", "site/g/*.md"],
    ["in scripts with an empty baseDir", "repo/scripts", "repo", "", "site/g/a.md", "site/g/*.md"],
    ["in scripts with .", "repo/scripts", "repo", ".", "site/g/a.md", "site/g/*.md"],
    ["in scripts with ./", "repo/scripts", "repo", "./", "site/g/a.md", "site/g/*.md"],
    ["in scripts with site at the provider root", "repo/scripts", "repo", "site", "site/g/a.md", "g/*.md"],
    ["in scripts when both site directories exist", "repo/scripts", "repo", "site", "scripts/site/g/a.md", "g/*.md"],
    ["in scripts when neither base directory exists", "repo/scripts", "repo", "missing", "scripts/missing/g/a.md", "g/*.md"],
    ["in scripts with site/../", "repo/scripts", "repo", "site/../", "site/g/a.md", "site/g/*.md"],
    ["above the provider at site/sub", "repo", "repo/site/sub", "site", "g/a.md", "sub/g/*.md"],
    ["at site/sub when its site exists", "repo", "repo/site/sub", "site", "site/g/a.md", "g/*.md"],
    ["at the repo root when site/site exists", "repo", "repo/site", "site", "site/g/a.md", "site/g/*.md"],
    ["outside the repo when site/site exists", "outside", "repo/site", "site", "site/g/a.md", "g/*.md"],
    ["outside the repo when the base directory was deleted", "outside", "repo", "deleted", "deleted/g/a.md", "g/*.md"],
  ])("resolves baseDir %s", async (scenario, cwd, providerDir, baseDir, filePath, pattern) => {
    const root = await mkdtemp(join(tmpdir(), "staticql-git-base-dir-"));
    const status = scenario.endsWith("was deleted") ? "D" : "A";
    try {
      await Promise.all(["outside", "repo/site/site", "repo/site/sub", "repo/scripts"].map((dir) =>
        mkdir(join(root, dir), { recursive: true })
      ));
      if (scenario === "at site/sub when its site exists") {
        await mkdir(join(root, "repo/site/sub/site"));
      }
      if (scenario === "in scripts when both site directories exist") {
        await mkdir(join(root, "repo/scripts/site"));
      }
      const diffProvider = new GitDiffProvider(join(root, providerDir));
      vi.spyOn(diffProvider, "diffLines").mockResolvedValue([{ status, path: filePath }]);
      vi.spyOn(diffProvider, "gitShow").mockResolvedValue(markdown("ignored", "Title"));
      const mockCwd = vi.spyOn(process, "cwd").mockReturnValue(join(root, cwd));
      try {
        await expect(extractDiff({
          baseRef: "base", headRef: "head", diffProvider,
          ...(baseDir === undefined ? {} : { baseDir }),
          config: { sources: { pages: { type: "markdown", pattern, schema: {}, index: { title: {} } } } },
        } as ExtractDiffOpts)).resolves.toEqual([entry(status, "a", "Title")]);
      } finally {
        mockCwd.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test.each([
  ["site", ["a"]],
  ["./site/", ["a"]],
  [".", ["site--a", "other--a", "site2--a"]],
  ["", ["site--a", "other--a", "site2--a"]],
  ["/site", ["site--a", "other--a", "site2--a"]],
  ["../site", ["a"]],
])("scopes GitHub repository paths for baseDir %j", async (baseDir, slugs) => {
  const fetch = vi.fn(async (url: string) => url.includes("/compare/")
    ? Response.json({ files: ["site/a.md", "other/a.md", "site2/a.md"].map((filename) => ({
      filename, status: "removed",
    })) })
    : new Response(markdown("ignored", "Title")));
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(extractDiff({
      baseRef: "base", headRef: "head", baseDir,
      config: { sources: { pages: { type: "markdown", pattern: "*.md", schema: {}, index: { title: {} } } } },
      diffProvider: new GitHubDiffProvider({ repo: "owner/repo" }),
    })).resolves.toEqual(slugs.map((slug) => entry("D", slug, "Title")));
    expect(fetch).toHaveBeenCalledTimes(slugs.length + 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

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

test("preserves existing custom index rows and warns when both callbacks are absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "staticql-custom-diff-"));
  const repository = new FsRepository(root);
  const logger = new ConsoleLogger("silent");
  const warn = vi.spyOn(logger, "warn");
  const config: StaticQLConfig = { sources: { pages: {
    type: "json", pattern: "p/*.json", schema: {},
    index: { title: {}, shared: {} }, customIndex: { length: {}, shared: {} },
  } } };
  const staticql = defineStaticQL(config)({ repository, options: { logger } });
  const file = "p/a.json";
  const before = '{"title":"Old","shared":"before"}';
  const after = '{"title":"Newer","shared":"after"}';
  const rowPath = "index/pages.length/004f/_index.jsonl";

  try {
    await repository.writeFile(file, before);
    await staticql.saveIndexes({ "pages.length": (rec) => rec.title + "-length" });
    const rows = await repository.readFile(rowPath);
    expect(rows).toContain('"v":"Old-length"');
    await repository.writeFile(file, after);

    const changes = await extractDiff({
      baseRef: "base", headRef: "head", baseDir: root, config,
      diffProvider: new InMemoryDiffProvider(
        [{ status: "M", path: file }],
        new Map([["base:" + file, before], ["head:" + file, after]])
      ),
    });
    await staticql.getIndexer().updateIndexesForFiles(changes);

    expect(changes).toEqual([{
      status: "M", source: "pages", slug: "a",
      fields: { title: ["Newer"], shared: ["after"], slug: "a" },
      oldFields: { title: ["Old"], shared: ["before"], slug: "a" },
    }]);
    expect(await repository.readFile(rowPath)).toContain('"v":"Old-length"');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('custom index "pages.length": no callback'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  [undefined, "p/a.md"],
  [resolve("site"), "/p/a.md"],
])("matches custom provider paths with baseDir %j and path %s", async (baseDir, file) => {
  await expect(extractDiff({
    baseRef: "base", headRef: "head",
    ...(baseDir === undefined ? {} : { baseDir }),
    config: { sources: { pages: {
      type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} },
    } } },
    diffProvider: new InMemoryDiffProvider(
      [{ status: "A", path: file }], new Map([["head:" + file, markdown("ignored", "Title")]])
    ),
  } as ExtractDiffOpts)).resolves.toEqual([entry("A", "a", "Title")]);
});

test("treats empty JSON files as absent", async () => {
  const content = '{"title":"Title"}';
  await expect(diff("M", "p/a.json", "p/*.json", "json", content, "")).resolves.toEqual([entry("A", "a", "Title")]);
  await expect(diff("M", "p/a.json", "p/*.json", "json", "", content)).resolves.toEqual([entry("D", "a", "Title")]);
  await expect(diff("D", "p/a.json", "p/*.json", "json", undefined, "")).resolves.toEqual([]);
});

test("treats an empty YAML base as absent for modifications", async () => {
  await expect(diff("M", "p/a.yaml", "p/*.yaml", "yaml", "title: Title", ""))
    .resolves.toEqual([entry("A", "a", "Title")]);
});

test.each(["A", "D"] as const)("emits %s for a zero-byte YAML file", async (status) => {
  await expect(diff(status, "p/a.yaml", "p/*.yaml", "yaml",
    status === "A" ? "" : undefined, status === "D" ? "" : undefined)).resolves.toEqual([
    { status, source: "pages", slug: "a", fields: { slug: "a", title: [] } },
  ]);
});

test("emits empty Markdown additions and deletions with just the slug", async () => {
  const file = "p/a.md";
  for (const status of ["A", "D"] as const) {
    const head = status === "A" ? "" : undefined;
    const base = status === "D" ? "" : undefined;
    await expect(diff(status, file, "p/*.md", "markdown", head, base)).resolves.toEqual([
      { status, source: "pages", slug: "a", fields: { slug: "a" } },
    ]);
  }
});

test("emits an addition when empty Markdown gains content without indexing the empty base", async () => {
  const file = "p/a.md";
  const indexer = vi.fn((rec) => rec.title.toLowerCase());
  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir: ".",
    config: { sources: { pages: {
      type: "markdown", pattern: "p/*.md", schema: {}, customIndex: { title: {} },
    } } },
    customIndexers: { "pages.title": indexer },
    diffProvider: new InMemoryDiffProvider(
      [{ status: "M", path: file }],
      new Map([["base:" + file, ""], ["head:" + file, markdown("ignored", "Title")]])
    ),
  })).resolves.toEqual([{ ...entry("A", "a", "Title"), fields: { title: ["Title", "title"], slug: "a" } }]);
  expect(indexer).toHaveBeenCalledTimes(1);
});

test.each([
  ["site", "/site/p/a.md"],
  ["./site", "./site/x/../p/a.md"],
  ["../site", "../site/p/a.md"],
])("normalizes custom provider paths with baseDir %s and preserves gitShow path %s", async (baseDir, file) => {
  const gitShow = vi.fn(async () => markdown("ignored", "Title"));
  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir,
    config: { sources: { pages: { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } } } },
    diffProvider: { async diffLines() { return [{ status: "A", path: file }]; }, gitShow },
  })).resolves.toEqual([entry("A", "a", "Title")]);
  expect(gitShow).toHaveBeenCalledExactlyOnceWith("head", file);
});

test("emits callback-free custom fields on both sides when either side has a value", async () => {
  const file = "p/a.json";
  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir: ".",
    config: { sources: { pages: {
      type: "json", pattern: "p/*.json", schema: {}, customIndex: { title: {}, absent: {} },
    } } },
    diffProvider: new InMemoryDiffProvider(
      [{ status: "M", path: file }], new Map([["base:" + file, '{"title":"Old"}'], ["head:" + file, "{}"]])
    ),
  })).resolves.toEqual([{
    status: "M", source: "pages", slug: "a",
    fields: { slug: "a", title: [] }, oldFields: { slug: "a", title: ["Old"] },
  }]);
});

test("keeps previous custom index rows alongside the article when diff fields omit it", async () => {
  const root = await mkdtemp(join(tmpdir(), "staticql-custom-field-"));
  try {
    const repository = new FsRepository(root);
    const sql = defineStaticQL({ sources: { pages: {
      type: "json", pattern: "p/*.json", schema: {}, customIndex: { title: {} },
    } } })({ repository });
    await repository.writeFile("p/a.json", '{"title":"Old"}');
    await sql.saveIndexes();
    await repository.writeFile("p/a.json", '{"title":"New"}');
    await sql.getIndexer().updateIndexesForFiles([{ status: "M", source: "pages", slug: "a", fields: { slug: "a" } }]);
    expect((await sql.from<SourceRecord, "title">("pages").where("title", "eq", "New").exec()).data).toMatchObject([{ slug: "a", title: "New" }]);
    expect((await sql.from<SourceRecord, "title">("pages").where("title", "eq", "Old").exec()).data.map((record) => record.slug)).toEqual(["a"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not call the YAML custom indexer on the empty side of a modification", async () => {
  const file = "p/a.yaml";
  const indexer = vi.fn((rec) => rec.title.toLowerCase());
  await expect(extractDiff({
    baseRef: "base", headRef: "head", baseDir: ".",
    config: { sources: { pages: {
      type: "yaml", pattern: "p/*.yaml", schema: {}, customIndex: { title: {} },
    } } },
    customIndexers: { "pages.title": indexer },
    diffProvider: new InMemoryDiffProvider(
      [{ status: "M", path: file }], new Map([["base:" + file, "title: Old"], ["head:" + file, ""]])
    ),
  })).resolves.toEqual([{
    status: "M", source: "pages", slug: "a", fields: { title: [], slug: "a" }, oldFields: { slug: "a", title: ["Old", "old"] },
  }]);
  expect(indexer).toHaveBeenCalledTimes(1);
});

test.each(["with the callback", "after a JSON round-trip without the callback"])(
  "matches a full rebuild when tags grow and aliases disappear %s",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "staticql-custom-tags-"));
    try {
      const repository = new FsRepository(root);
      const config: StaticQLConfig = { sources: { pages: {
        type: "json", pattern: "p/*.json", schema: {}, customIndex: { tags: {} },
      } } };
      const sql = defineStaticQL(config)({ repository });
      const customIndexers = { "pages.tags": (rec: SourceRecord) => rec.aliases };
      const file = "p/a.json";
      const before = JSON.stringify({ tags: ["base"], aliases: [["base", "alias", [42, null]]] });
      const after = JSON.stringify({ tags: ["base", "added"] });
      const otherFile = "p/b.json";
      const otherBefore = JSON.stringify({ tags: ["other"] });
      const otherAfter = JSON.stringify({ tags: ["other", "added"] });
      await repository.writeFile(file, before);
      await repository.writeFile(otherFile, otherBefore);
      await sql.saveIndexes(customIndexers);
      await repository.writeFile(file, after);
      await repository.writeFile(otherFile, otherAfter);
      const changes = await extractDiff({
        baseRef: "base", headRef: "head", baseDir: root, config, customIndexers,
        diffProvider: new InMemoryDiffProvider(
          [{ status: "M", path: file }, { status: "M", path: otherFile }],
          new Map([[`base:${file}`, before], [`head:${file}`, after],
            [`base:${otherFile}`, otherBefore], [`head:${otherFile}`, otherAfter]])
        ),
      });
      expect(changes).toEqual([{
        status: "M", source: "pages", slug: "a",
        fields: { tags: ["base", "added"], slug: "a" },
        oldFields: { tags: ["base", "alias", "42"], slug: "a" },
      }, {
        status: "M", source: "pages", slug: "b",
        fields: { tags: ["other", "added"], slug: "b" },
        oldFields: { tags: ["other"], slug: "b" },
      }]);

      if (mode === "with the callback") {
        await sql.getIndexer(customIndexers).updateIndexesForFiles(changes);
      } else {
        await sql.getIndexer().updateIndexesForFiles(JSON.parse(JSON.stringify(changes)));
      }
      const snapshot = async () => {
        const paths = await repository.listFiles("index/");
        return Promise.all(paths.sort().map(async (path) => [path, await repository.readFile(path)]));
      };
      const incremental = await snapshot();
      await repository.removeDir("index");
      await sql.saveIndexes(customIndexers);
      expect(incremental).toEqual(await snapshot());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test.each([["undefined", undefined], ["null", null]])(
  "clears a custom index after JSON round-trip when the callback returns %s",
  async (_label, missing) => {
    const root = await mkdtemp(join(tmpdir(), "staticql-custom-diff-"));
    try {
      const repository = new FsRepository(root);
      const config: StaticQLConfig = { sources: { pages: {
        type: "markdown", pattern: "p/*.md", schema: {}, customIndex: { category: {} },
      } } };
      const sql = defineStaticQL(config)({ repository });
      const customIndexers = { "pages.category": (rec: SourceRecord) =>
        rec.title === "Missing" ? missing : rec.title,
      };
      const shared = markdown("a", "Shared");
      const absent = markdown("a", "Missing");
      const oldC = markdown("c", "Missing");
      await repository.writeFile("p/a.md", shared);
      await repository.writeFile("p/b.md", markdown("b", "Shared"));
      await repository.writeFile("p/c.md", oldC);
      await sql.saveIndexes(customIndexers);
      const search = async () => (await sql.from<SourceRecord, "category">("pages")
        .where("category", "eq", "Shared").exec()).data.map(({ slug }) => slug).sort();
      expect(await search()).toEqual(["a", "b"]);

      const next = markdown("c", "New");
      await repository.writeFile("p/a.md", absent);
      await repository.writeFile("p/c.md", next);
      const changes = await extractDiff({
        baseRef: "base", headRef: "head", baseDir: root, config, customIndexers,
        diffProvider: new InMemoryDiffProvider(
          [{ status: "M", path: "p/a.md" }, { status: "M", path: "p/c.md" }],
          new Map([["base:p/a.md", shared], ["head:p/a.md", absent],
            ["base:p/c.md", oldC], ["head:p/c.md", next]])
        ),
      });
      const serialized = JSON.parse(JSON.stringify(changes));
      await sql.getIndexer().updateIndexesForFiles(serialized);

      expect.soft(await search()).toEqual(["b"]);
      expect(serialized).toMatchObject([
        { status: "M", slug: "a", fields: { category: [] }, oldFields: { category: "Shared" } },
        { status: "M", slug: "c", fields: { category: "New" }, oldFields: { category: [] } },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test.each([
  ["Markdown", "markdown", "md", markdown("a", "Shared"), markdown("b", "Shared")],
  ["YAML", "yaml", "yaml", "title: Shared", "title: Shared"],
])("clears a custom index after JSON round-trip when %s becomes empty", async (_label, type, ext, before, other) => {
  const root = await mkdtemp(join(tmpdir(), "staticql-custom-diff-"));
  const file = `p/a.${ext}`;
  try {
    const repository = new FsRepository(root);
    const config: StaticQLConfig = { sources: { pages: {
      type, pattern: `p/*.${ext}`, schema: {}, customIndex: { category: {} },
    } } };
    const sql = defineStaticQL(config)({ repository });
    const callback = vi.fn((rec: SourceRecord) => rec.title);
    const customIndexers = { "pages.category": callback };
    await repository.writeFile(file, before);
    await repository.writeFile(`p/b.${ext}`, other);
    await sql.saveIndexes(customIndexers);
    const indexer = sql.getIndexer();
    const search = async () => (await indexer.findExactIndexLines("pages", "category", "Shared"))
      .flatMap(({ ref }) => Object.keys(ref)).sort();
    expect(await search()).toEqual(["a", "b"]);

    callback.mockClear();
    await repository.writeFile(file, "");
    const changes = await extractDiff({
      baseRef: "base", headRef: "head", baseDir: root, config, customIndexers,
      diffProvider: new InMemoryDiffProvider(
        [{ status: "M", path: file }],
        new Map([[`base:${file}`, before], [`head:${file}`, ""]])
      ),
    });
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Shared" }));
    const serialized = JSON.parse(JSON.stringify(changes));
    await indexer.updateIndexesForFiles(serialized);

    expect.soft(await search()).toEqual(["b"]);
    expect(serialized).toMatchObject([
      { status: "M", slug: "a", fields: { category: [] }, oldFields: { category: "Shared" } },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ignores a body-only Markdown edit when only an unrelated source has a custom index", async () => {
  const file = "p/a.md";
  const before = "---\ntitle: Same\n---\nBefore";
  const after = "---\ntitle: Same\n---\nAfter";
  const pages = { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } };
  const options = {
    baseRef: "base", headRef: "head", baseDir: ".",
    diffProvider: new InMemoryDiffProvider([{ status: "M", path: file }],
      new Map([[`base:${file}`, before], [`head:${file}`, after]])),
  };
  await expect(extractDiff({ ...options, config: { sources: { pages } } })).resolves.toEqual([]);
  await expect(extractDiff({ ...options, config: { sources: { pages,
    other: { type: "json", pattern: "other/*.json", schema: {}, customIndex: { title: {} } },
  } } })).resolves.toEqual([]);
});

test.each(["../site", "../../site", "..site", ".."])(
  "uses the GitHub repository root to resolve %s across renames",
  async (baseDir) => {
    const dir = baseDir === "..site" ? "..site" : "site";
    const fetch = vi.fn(async (url: string) => url.includes("/compare/")
      ? Response.json({ files: [
        { status: "renamed", previous_filename: `${dir}/old.md`, filename: "other/new.md" },
        { status: "renamed", previous_filename: "else/old.md", filename: `${dir}/new.md` },
      ] })
      : new Response(markdown("ignored", "Title")));
    vi.stubGlobal("fetch", fetch);
    try {
      const changes = await extractDiff({
        baseRef: "base", headRef: "head", baseDir,
        diffProvider: new GitHubDiffProvider({ repo: "org/repo" }),
        config: { sources: { pages: { type: "markdown", pattern: "*.md", schema: {} } } },
      });
      expect(changes.map(({ status, slug }) => [status, slug])).toEqual(baseDir === ".."
        ? [["D", "site--old"], ["A", "other--new"], ["D", "else--old"], ["A", "site--new"]]
        : [["D", "old"], ["A", "new"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

test("uses the provider-relative directory after its last file is deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "staticql-git-deleted-dir-"));
  await mkdir(join(root, "scripts"));
  const diffProvider = new GitDiffProvider(root);
  vi.spyOn(diffProvider, "diffLines").mockResolvedValue([{ status: "D", path: "site/g/a.md" }]);
  vi.spyOn(diffProvider, "gitShow").mockResolvedValue(markdown("ignored", "Title"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(join(root, "scripts"));
  try {
    await expect(extractDiff({
      baseRef: "base", headRef: "head", baseDir: "site", diffProvider,
      config: { sources: { pages: { type: "markdown", pattern: "g/*.md", schema: {}, index: { title: {} } } } },
    })).resolves.toEqual([entry("D", "a", "Title")]);
  } finally {
    cwd.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["JSON article", "json", false],
  ["YAML article", "yaml", false],
  ["JSON relation target", "json", true],
] as const)("updates order-sensitive custom values after reordering keys in a %s", async (_label, type, related) => {
  const config: StaticQLConfig = { sources: {
    p: {
      type, pattern: `p/*.${type}`, schema: { type: "object" }, customIndex: { first: {} },
      ...(related ? { relations: { g: { type: "hasOne", to: "t", localKey: "parent", foreignKey: "slug" } } } : {}),
    },
    ...(related ? { t: { type, pattern: `t/*.${type}`, schema: { type: "object" } } } : {}),
  } };
  const file = `${related ? "t" : "p"}/a.${type}`;
  const before = type === "json" ? '{"names":{"en":"Old","ja":"New"}}' : "names:\n  en: Old\n  ja: New\n";
  const after = type === "json" ? '{"names":{"ja":"New","en":"Old"}}' : "names:\n  ja: New\n  en: Old\n";
  const customIndexers = {
    "p.first": (row: SourceRecord) => Object.values((related ? row.g?.names : row.names) ?? {})[0],
  };
  const root = await mkdtemp(join(tmpdir(), "staticql-key-order-"));
  try {
    const repository = new FsRepository(root);
    if (related) await repository.writeFile(`p/a.${type}`, '{"parent":"a"}');
    await repository.writeFile(file, before);
    const sql = defineStaticQL(config)({ repository });
    await sql.saveIndexes(customIndexers);
    await repository.writeFile(file, after);
    const changes = await extractDiff({
      config, customIndexers, baseDir: ".", baseRef: "base", headRef: "head",
      diffProvider: new InMemoryDiffProvider([{ status: "M", path: file }],
        new Map([[`base:${file}`, before], [`head:${file}`, after]])),
    });
    expect(changes.map(({ status, source }) => [status, source])).toEqual([["M", related ? "t" : "p"]]);
    await sql.getIndexer(customIndexers).updateIndexesForFiles(JSON.parse(JSON.stringify(changes)));
    for (const [term, hits] of [["Old", []], ["New", ["a"]]] as const) {
      const { data } = await sql.from<SourceRecord, "first">("p").where("first", "eq", term).exec();
      expect(data.map(({ slug }) => slug)).toEqual(hits);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
