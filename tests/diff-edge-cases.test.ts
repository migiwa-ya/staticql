import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import type { StaticQLConfig } from "../src/index.js";
import { registerParser } from "../src/parser/index.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import { GitDiffProvider, GitHubDiffProvider, type DiffLine, type DiffProvider } from "../src/diff/providers/index.js";

type Change = DiffLine & { before?: string; after?: string };

function fixtureProvider(changes: Change[]): DiffProvider {
  return {
    async diffLines() {
      return changes.map(({ status, path }) => ({ status, path }));
    },
    async gitShow(ref, file) {
      const change = changes.find((entry) => entry.path === file);
      const content = ref === "before" ? change?.before : ref === "after" ? change?.after : undefined;
      if (content === undefined) throw new Error(`Unexpected file request: ${ref}:${file}`);
      return content;
    },
  };
}

// Supply file history in memory while retaining provider-relative path semantics.
class FixtureGitProvider extends GitDiffProvider {
  private readonly history: DiffProvider;

  constructor(baseDir: string, changes: Change[]) {
    super(baseDir);
    this.history = fixtureProvider(changes);
  }

  override diffLines(baseRef: string, headRef: string) {
    return this.history.diffLines(baseRef, headRef);
  }

  override gitShow(ref: string, file: string) {
    return this.history.gitShow(ref, file);
  }
}

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const config: StaticQLConfig = { sources: {
  posts: { type: "json", pattern: "posts/*.json", schema: {}, index: { title: {} } },
} };

function diff(baseDir: string, diffProvider: DiffProvider, extra: Partial<Parameters<typeof extractDiff>[0]> = {}) {
  return extractDiff({ baseDir, baseRef: "before", headRef: "after", config, diffProvider, ...extra });
}

it("matches absolute paths and normalizes parent segments without accepting a sibling path", async () => {
  const baseDir = path.resolve("missing-diff-base", "content");
  const absolute = baseDir + "/discard/../posts/absolute.json";
  const escaped = baseDir + "/../posts/outside.json";
  expect(await diff(baseDir, fixtureProvider([
    { status: "A", path: absolute, after: '{"title":"absolute"}' },
    { status: "A", path: escaped, after: '{"title":"outside"}' },
  ]))).toEqual([
    { source: "posts", status: "A", slug: "absolute", fields: { slug: "absolute", title: ["absolute"] } },
  ]);
  expect(await diff("..\\content", fixtureProvider([
    { status: "A", path: "../content/staging/../posts/relative.json", after: '{"title":"relative"}' },
    { status: "A", path: "../elsewhere/posts/outside.json", after: '{"title":"outside"}' },
  ]))).toEqual([
    { source: "posts", status: "A", slug: "relative", fields: { slug: "relative", title: ["relative"] } },
  ]);
});

it("selects a missing cwd-relative base from matching history paths", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "staticql-diff-edges-"));
  roots.push(root);
  const baseDir = path.basename(root);
  const cwdPath = path.resolve(baseDir, "posts", "deleted.json");
  const provider = new FixtureGitProvider(root, [
    { status: "D", path: path.relative(root, cwdPath), before: '{"title":"gone"}' },
    { status: "D", path: "unrelated.json", before: '{"title":"unrelated"}' },
  ]);
  expect(await diff(baseDir, provider)).toEqual([
    { source: "posts", status: "D", slug: "deleted", fields: { slug: "deleted", title: ["gone"] } },
  ]);
});

it("uses provider-relative history when a base path has a file as a parent", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "staticql-diff-edges-"));
  roots.push(root);
  const baseDir = path.join(path.basename(root), "content");
  await fs.writeFile(path.join(root, path.basename(root)), "replaced by a file");
  const provider = new FixtureGitProvider(root, [
    { status: "D", path: `${baseDir}/posts/deleted.json`, before: '{"title":"gone"}' },
    { status: "D", path: "outside.json", before: '{"title":"outside"}' },
  ]);
  expect(await diff(baseDir, provider, { config: { sources: {
    posts: { ...config.sources.posts, pattern: "*.json" },
  } } })).toEqual([
    { source: "posts", status: "D", slug: "posts--deleted", fields: { slug: "posts--deleted", title: ["gone"] } },
  ]);
});

it("uses the file slug for missing and empty array slugs and reports removed and numeric elements", async () => {
  const changes: Change[] = [
    {
      status: "M", path: "posts/group.json",
      before: '[{"slug":"removed","title":"gone"},{"slug":17,"title":"before"}]',
      after: '[{"title":"file fallback"},{"slug":17,"title":"after"}]',
    },
    { status: "A", path: "posts/second.json", after: '[{"slug":"","title":"empty slug"}]' },
  ];
  expect(await diff(".", fixtureProvider(changes))).toEqual([
    { source: "posts", status: "A", slug: "group", fields: { slug: "group", title: ["file fallback"] } },
    { source: "posts", status: "D", slug: "removed", fields: { slug: "removed", title: ["gone"] } },
    { source: "posts", status: "M", slug: "17", fields: { slug: "17", title: ["after"] },
      oldFields: { slug: "17", title: ["before"] } },
    { source: "posts", status: "A", slug: "second", fields: { slug: "second", title: ["empty slug"] } },
  ]);
});

it("separates empty-file changes, body edits and unchanged articles with custom indexes", async () => {
  const settings: StaticQLConfig = { sources: {
    ...config.sources,
    pages: {
      type: "markdown", pattern: "pages/*.md", schema: {},
      index: { title: {} }, customIndex: { marker: {} },
    },
  } };
  const markdown = "---\ntitle: same\n---\n";
  expect(await diff(".", fixtureProvider([
    { status: "M", path: "posts/empty.json", before: "", after: "" },
    { status: "M", path: "posts/cleared.json", before: '{"title":"removed"}', after: "" },
    { status: "A", path: "pages/new.md", after: markdown },
    { status: "M", path: "pages/empty.md", before: "", after: "" },
    { status: "M", path: "pages/body.md", before: markdown + "old", after: markdown + "new" },
    { status: "M", path: "pages/unchanged.md", before: markdown, after: markdown },
    { status: "M", path: "pages/cleared.md", before: "body only", after: "" },
    { status: "M", path: "posts/format.json", before: '{"title":"same"}', after: '{ "title": "same" }' },
  ]), {
    config: settings,
    customIndexers: { "pages.marker": () => ["computed", [null, 7]] },
  })).toEqual([
    { source: "posts", status: "D", slug: "cleared", fields: { slug: "cleared", title: ["removed"] } },
    { source: "pages", status: "A", slug: "new", fields: { slug: "new", title: ["same"], marker: ["computed", [null, 7]] } },
    { source: "pages", status: "M", slug: "body", fields: { slug: "body", title: ["same"], marker: ["computed", [null, 7]] },
      oldFields: { slug: "body", title: ["same"], marker: ["computed", [null, 7]] } },
    { source: "pages", status: "M", slug: "cleared", fields: { slug: "cleared", title: [], marker: [] },
      oldFields: { slug: "cleared", title: [], marker: ["computed", [null, 7]] } },
  ]);
});

it("includes raw through keys without inventing values for omitted custom indexes", async () => {
  const settings: StaticQLConfig = { sources: {
    posts: {
      ...config.sources.posts,
      index: { "tags.label": {}, "tags.details": {}, "tags.color": {} },
      relations: { tags: {
        type: "hasManyThrough", through: "links", to: "tags",
        sourceLocalKey: "slug", throughForeignKey: "post", throughLocalKey: "tag", targetForeignKey: "slug",
      } },
    },
    links: { type: "json", pattern: "links/*.json", schema: {} },
    tags: { type: "json", pattern: "tags/*.json", schema: {}, customIndex: { label: {}, details: {} } },
  } };
  expect(await diff(".", fixtureProvider([
    { status: "M", path: "links/one.json", before: '{"post":"p","tag":"a"}', after: '{"post":"p","tag":"b"}' },
    { status: "M", path: "tags/a.json", before: '{}', after: '{"label":"raw","color":"blue"}' },
  ]), { config: settings })).toEqual([
    { source: "links", status: "M", slug: "one", fields: { slug: "one", post: ["p"], tag: ["b"] },
      oldFields: { slug: "one", post: ["p"], tag: ["a"] } },
    { source: "tags", status: "M", slug: "a", fields: { slug: "a", label: ["raw"], color: ["blue"] },
      oldFields: { slug: "a", label: [], color: [] } },
  ]);
});

it("extracts added and copied GitHub files with repository-relative paths", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ files: [
    { status: "added", filename: "content/posts/added.json" },
    { status: "copied", filename: "content/posts/copied.json" },
    { status: "added", filename: "other/posts/outside.json" },
  ] }));
  const history = fixtureProvider([
    { status: "A", path: "content/posts/added.json", after: '{"title":"added"}' },
    { status: "A", path: "content/posts/copied.json", after: '{"title":"copied"}' },
  ]);
  class FixtureGitHubProvider extends GitHubDiffProvider {
    override gitShow(ref: string, file: string) {
      return history.gitShow(ref, file);
    }
  }

  expect(await diff("../../content", new FixtureGitHubProvider({ repo: "example/repo" }))).toEqual([
    { source: "posts", status: "A", slug: "added", fields: { slug: "added", title: ["added"] } },
    { source: "posts", status: "A", slug: "copied", fields: { slug: "copied", title: ["copied"] } },
  ]);
});

it("extracts a custom index change from a nested getter", async () => {
  registerParser("getter-json", ({ rawContent }) => {
    const { title } = JSON.parse(String(rawContent));
    return { meta: { get title() { return title; } } };
  });
  expect(await diff(".", fixtureProvider([
    { status: "M", path: "posts/a.json", before: '{"title":"Old"}', after: '{"title":"New"}' },
  ]), {
    config: { sources: {
      posts: { ...config.sources.posts, type: "getter-json", index: {}, customIndex: { label: {} } },
    } },
    customIndexers: { "posts.label": (row) => row.meta.title },
  })).toEqual([
    { source: "posts", status: "M", slug: "a", fields: { slug: "a", label: "New" },
      oldFields: { slug: "a", label: "Old" } },
  ]);
});

it("emits changes without evaluating an unused getter", async () => {
  let getterCalls = 0;
  registerParser("unused-getter-json", ({ rawContent }) => {
    const { title } = JSON.parse(String(rawContent));
    return {
      title,
      meta: {
        get preview() {
          getterCalls++;
          const preview = Promise.reject(new Error("preview unavailable"));
          // Keep the call count as the regression signal.
          void preview.catch(() => {});
          return preview;
        },
      },
    };
  });
  expect(await diff(".", fixtureProvider([
    { status: "M", path: "posts/a.json", before: '{"title":"Old"}', after: '{"title":"New"}' },
  ]), {
    config: { sources: {
      posts: { ...config.sources.posts, type: "unused-getter-json", index: {}, customIndex: { label: {} } },
    } },
    customIndexers: { "posts.label": (row) => row.title },
  })).toEqual([
    { source: "posts", status: "M", slug: "a", fields: { slug: "a", label: "New" },
      oldFields: { slug: "a", label: "Old" } },
  ]);
  expect(getterCalls).toBe(0);
});

it("emits changes only when the custom index value from a class getter differs", async () => {
  class Meta {
    #value: bigint;

    constructor(value: bigint) {
      this.#value = value;
    }

    get value() {
      return this.#value;
    }
  }

  registerParser("class-getter-json", ({ rawContent }) => {
    const { value } = JSON.parse(String(rawContent));
    return { meta: new Meta(BigInt(value)) };
  });
  expect(await diff(".", fixtureProvider([
    { status: "M", path: "posts/a.json", before: '{"value":"1"}', after: '{"value":"2"}' },
    { status: "M", path: "posts/b.json", before: '{"value":"1"}', after: '{ "value": "1" }' },
  ]), {
    config: { sources: {
      posts: { ...config.sources.posts, type: "class-getter-json", index: {}, customIndex: { label: {} } },
    } },
    customIndexers: { "posts.label": (row) => row.meta.value },
  })).toEqual([
    { source: "posts", status: "M", slug: "a", fields: { slug: "a", label: 2n },
      oldFields: { slug: "a", label: 1n } },
  ]);
});
