import { gzipSync } from "node:zlib";
import { FetchRepository } from "../src/repository/FetchRepository.js";
import { ScriptRepository } from "../src/repository/ScriptRepository.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { defineStaticQL } from "../src/index.js";
import { SourceConfigResolver as Resolver, type SourceRecord } from "../src/SourceConfigResolver.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { CachedRepository } from "../src/repository/CachedRepository.js";
import { InMemoryCacheProvider } from "../src/cache/InMemoryCacheProvider.js";
import { MultiRepository } from "../src/repository/MultiRepository.js";
import { R2Repository, type R2Bucket } from "../src/repository/R2Repository.js";

function bucketWithKeys(keys: string[]): R2Bucket & { keys: string[] } {
  return {
    keys,
    async put(key) { keys.push(key); },
    async get(key) { return keys.includes(key) ? {
      body: new Response(key).body!,
      async text() { return key; },
      async arrayBuffer() { return new ArrayBuffer(0); },
    } : null; },
    async delete(key) {
      const index = keys.indexOf(key);
      if (index !== -1) keys.splice(index, 1);
    },
    async list({ prefix = "", cursor } = {}) {
      const matching = keys.filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const end = start + 1000;
      return {
        objects: matching.slice(start, end).map((key) => ({ key })),
        truncated: end < matching.length,
        cursor: String(end),
      };
    },
  };
}

it("lists via the repository configured for the source name", async () => {
  const fallback = new R2Repository(bucketWithKeys(["p/fallback.md"]));
  const articles = new R2Repository(bucketWithKeys(["p/selected.md"]));
  const multi = new MultiRepository(fallback, { articles });
  multi.setResolver(new Resolver({ articles: { type: "markdown", pattern: "p/*.md", schema: {} } }));
  await expect(multi.listFiles("p/*.md")).resolves.toEqual(["p/selected.md"]);
});

it("lists and reads R2 keys inside the configured prefix", async () => {
  const bucket = bucketWithKeys(["wiki/p/in.md", "p/out.md", "wiki2/p/neighbor.md"]);
  const repository = new R2Repository(bucket, "wiki");
  await repository.writeFile("p/new.md", "new");
  const paths = await repository.listFiles("p/");
  expect(paths).toEqual(["p/in.md", "p/new.md"]);
  await expect(repository.readFile(paths[0])).resolves.toBe("wiki/p/in.md");
});

it("lists R2 keys beyond the first page", async () => {
  const keys = Array.from({ length: 1002 }, (_, index) => `p/${index}.md`);
  await expect(new R2Repository(bucketWithKeys(keys)).listFiles("p/")).resolves.toEqual([...keys].sort());
});

it.each([
  ["", ["a.md", "p/x.md", "p/x2.md", "p/y.md"]],
  ["p/x", ["p/x.md", "p/x2.md"]],
])("lists R2 keys by prefix %j when there is no exact key", async (prefix, paths) => {
  const repository = new R2Repository(bucketWithKeys([
    "wiki/p/y.md", "wiki/p/x2.md", "wiki/a.md", "wiki/p/x.md", "wiki2/out.md",
  ]), "wiki");
  await expect(repository.listFiles(prefix)).resolves.toEqual(paths);
});

it("removes all R2 directory pages without touching neighbors", async () => {
  const neighbors = ["wiki/dir", "wiki/dir2/a.md", "dir/out.md"];
  const bucket = bucketWithKeys([...neighbors, ...Array.from({ length: 1002 }, (_, index) => `wiki/dir/${index}.md`)]);
  await new R2Repository(bucket, "wiki").removeDir("dir/");
  expect(bucket.keys).toEqual(neighbors);
});

it.each(["", "/"])("rejects R2 bucket-wide removal for %j", async (path) => {
  const bucket = bucketWithKeys(["p/a.md"]);
  await expect(new R2Repository(bucket).removeDir(path)).rejects.toThrow();
  expect(bucket.keys).toEqual(["p/a.md"]);
});

it.each([
  ["p/**/*.md", ["foo", "a--foo", "日 本.v2"], ["p/foo.md", "p/a/foo.md", "p/日 本.v2.md"]],
  ["*.md", ["foo"], ["foo.md"]],
  ["p/2024-*.md", ["2024-foo", "2023-foo"], ["p/2024-foo.md"]],
  ["p/*.md", ["sub--b", "sub/b", "", "--a", "a--", "a----b", ".", "..", "a--..--b", "/a", "C:/a", "a\\b", "a\u0085b", "a\nb"], ["p/sub/b.md", "p/sub/b.md"]],
])("builds and checks slug paths for %s", (pattern, slugs, paths) => {
  expect(Resolver.getSourcePathsBySlugs(pattern, slugs)).toEqual(paths);
});

it("removes only the final extension from a slug path", () => {
  expect(Resolver.getSlugFromPath("p/*.md", "p/a.md.md/b.md.md")).toBe("a.md.md--b.md");
});

it("matches long paths against multiple wildcards", () => {
  const slug = "a".repeat(100_000);
  expect(Resolver.getSourcePathsBySlugs("p/*z*.md", [slug, slug + " z"])).toEqual([`p/${slug} z.md`]);
});

it.each(["FS", "R2"])("filters and sorts %s glob listings by path", async (kind) => {
  const keys = ["p/sub/b.md", "p/sub-z.md", "p/2024-a.md", "p/2024-b.txt", "p/memo.txt", "p/.DS_Store", "root.md", "root.txt"];
  const root = await mkdtemp(join(tmpdir(), "staticql-list-"));
  try {
    const repository = kind === "FS" ? new FsRepository(root) : new R2Repository(bucketWithKeys([...keys]));
    if (kind === "FS") for (const key of keys) await repository.writeFile(key, "");
    await expect(repository.listFiles("p/*.md")).resolves.toEqual(["p/2024-a.md", "p/sub-z.md", "p/sub/b.md"]);
    await expect(repository.listFiles("p/2024-*.md")).resolves.toEqual(["p/2024-a.md"]);
    await expect(repository.listFiles("*.md")).resolves.toEqual(["p/2024-a.md", "p/sub-z.md", "p/sub/b.md", "root.md"]);
    await expect(repository.listFiles("p/")).resolves.toEqual(keys.filter((key) => key.startsWith("p/")).sort());
    await expect(repository.listFiles("root.md")).resolves.toEqual(["root.md"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps public glob matching segment-based while slug paths can span directories", () => {
  expect(Resolver.getSourcePathsBySlugs("p/*.md", ["direct", "sub--nested"])).toEqual([
    "p/direct.md", "p/sub/nested.md",
  ]);
  expect(Resolver.patternTest("p/*.md", "p/direct.md")).toBe(true);
  expect(Resolver.patternTest("p/*.md", "p/sub/nested.md")).toBe(false);
  expect(Resolver.patternTest("p/**/*.md", "p/direct.md")).toBe(true);
  expect(Resolver.patternTest("p/**/*.md", "p/sub/nested.md")).toBe(true);
});

it("falls back from an empty source listing without listing the same repository twice", async () => {
  const fallback = new R2Repository(bucketWithKeys(["p/a.json"]));
  const empty = new R2Repository(bucketWithKeys(["p/a.json"]));
  const list = vi.spyOn(empty, "listFiles").mockResolvedValue([]);
  const resolver = new Resolver({ p: { type: "json", pattern: "p/*.json", schema: {} } });
  const multi = new MultiRepository(fallback, { p: empty });
  multi.setResolver(resolver);
  await expect(multi.listFiles("p/*.json")).resolves.toEqual(["p/a.json"]);

  list.mockClear();
  const same = new MultiRepository(empty, { p: empty });
  same.setResolver(resolver);
  await expect(same.listFiles("p/*.json")).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(1);
});

it("checks fallback articles against the dedicated repository after an empty listing", async () => {
  const fallback = new R2Repository(bucketWithKeys(["p/missing.md", "p/present.md", "p/unknown.md"]));
  const dedicated = new R2Repository(bucketWithKeys(["p/present.md"]));
  vi.spyOn(dedicated, "listFiles").mockResolvedValue([]);
  const exists = dedicated.exists.bind(dedicated);
  vi.spyOn(dedicated, "exists").mockImplementation(async (file) => {
    if (file === "p/unknown.md") throw new Error("exists unavailable");
    return exists(file);
  });
  const multi = new MultiRepository(fallback, { pages: dedicated });
  multi.setResolver(new Resolver({ pages: { type: "markdown", pattern: "p/*.md", schema: {} } }));

  for (const repository of [multi, multi.forSource("pages")]) {
    await expect(repository.listFiles("p/*.md")).resolves.toEqual(["p/present.md", "p/unknown.md"]);
  }
});

it.each(["p/sub/b.json", "index/p.slug/_prefixes.jsonl"])("routes reads of %s", async (file) => {
  const fallback = new R2Repository(bucketWithKeys([]), "default");
  const source = new R2Repository(bucketWithKeys([]), "source");
  const destination = file.startsWith("index/") ? fallback : source;
  await destination.writeFile(file, "");
  const multi = new MultiRepository(fallback, { p: source, indexes: source });
  multi.setResolver(new Resolver({
    p: { type: "json", pattern: "p/*.json", schema: {} },
    indexes: { type: "json", pattern: "index/**/*.jsonl", schema: {} },
  }));
  await expect(multi.exists(file)).resolves.toBe(true);
  await expect(multi.readFile(file)).resolves.toBe((destination === fallback ? "default/" : "source/") + file);
  expect(await new Response(await multi.openFileStream(file)).text()).toBe(
    (destination === fallback ? "default/" : "source/") + file
  );
});

it("lists only an exact R2 key and its directory descendants", async () => {
  const repository = new R2Repository(bucketWithKeys(["tags.json", "tags.json.bak", "tags.json/a"]));
  await expect(repository.listFiles("tags.json")).resolves.toEqual(["tags.json", "tags.json/a"]);
  await expect(repository.listFiles("tags.json/")).resolves.toEqual(["tags.json/a"]);
});

it.each([false, true])("routes an overlapping nested path to its folder match (docs repository: %s)", async (dedicatedDocs) => {
  const file = "docs/blog/post.md";
  const fallback = new R2Repository(bucketWithKeys(["default/" + file]), "default");
  const docs = new R2Repository(bucketWithKeys(["docs-repo/" + file]), "docs-repo");
  const blog = new R2Repository(bucketWithKeys(["blog-repo/" + file]), "blog-repo");
  const multi = new MultiRepository(fallback, dedicatedDocs ? { docs, blog } : { blog });
  multi.setResolver(new Resolver({
    docs: { type: "markdown", pattern: "docs/*.md", schema: {} },
    blog: { type: "markdown", pattern: "docs/blog/*.md", schema: {} },
  }));
  await expect(multi.readFile(file)).resolves.toBe("blog-repo/" + file);
});

it.each(["files", "empty", "error"])("tries the default listing after a source error (%s)", async (outcome) => {
  const file = "p/a.json";
  const sourceError = new Error("Source listing failed");
  const fallback = new R2Repository(bucketWithKeys(outcome === "files" ? [file] : []));
  const source = new R2Repository(bucketWithKeys([]));
  vi.spyOn(source, "listFiles").mockRejectedValue(sourceError);
  const fallbackList = vi.spyOn(fallback, "listFiles");
  if (outcome === "error") fallbackList.mockRejectedValue(new Error("Default listing failed"));
  const multi = new MultiRepository(fallback, { p: source });
  multi.setResolver(new Resolver({ p: { type: "json", pattern: "p/*.json", schema: {} } }));

  const paths = multi.listFiles("p/*.json");
  if (outcome === "files") await expect(paths).resolves.toEqual([file]);
  else await expect(paths).rejects.toBe(sourceError);
  expect(fallbackList).toHaveBeenCalledWith("p/*.json");
});

it("resolves every source in definition order after resolving one source", () => {
  const resolver = new Resolver({
    p: { type: "json", pattern: "p/*.json", schema: {} },
    g: { type: "json", pattern: "g/*.json", schema: {} },
  });
  const g = resolver.resolveOne("g");
  const all = resolver.resolveAll();
  expect(all.map(({ name }) => name)).toEqual(["p", "g"]);
  expect(all[1]).toBe(g);
});

it("forwards the resolver to the default, source and write repositories", () => {
  const fallback = Object.assign(new R2Repository(bucketWithKeys([])), { setResolver: vi.fn() });
  const source = Object.assign(new R2Repository(bucketWithKeys([])), { setResolver: vi.fn() });
  const writer = Object.assign(new R2Repository(bucketWithKeys([])), { setResolver: vi.fn() });
  const resolver = new Resolver({ pages: { type: "markdown", pattern: "p/*.md", schema: {} } });

  new MultiRepository(fallback, { pages: source }, writer).setResolver(resolver);

  for (const repository of [fallback, source, writer]) {
    expect(repository.setResolver).toHaveBeenCalledExactlyOnceWith(resolver);
  }
});

it("sets the resolver when repositories have no setResolver hook", () => {
  const fallback = new R2Repository(bucketWithKeys([]));
  const source = new R2Repository(bucketWithKeys([]));
  const writer = new R2Repository(bucketWithKeys([]));
  const multi = new MultiRepository(fallback, { pages: source }, writer);

  expect(() => multi.setResolver(new Resolver({}))).not.toThrow();
});

it.each([
  ["index/page.json", "index/*.json"],
  ["indexer/a.jsonl", "indexer/*.jsonl"],
])("routes %s through normal source matching", async (file, pattern) => {
  const fallback = new R2Repository(bucketWithKeys([`default/${file}`]), "default");
  const source = new R2Repository(bucketWithKeys([`source/${file}`]), "source");
  const multi = new MultiRepository(fallback, { pages: source });
  multi.setResolver(new Resolver({ pages: { type: "json", pattern, schema: {} } }));

  await expect(multi.readFile(file)).resolves.toBe(`source/${file}`);
});

it("reports when no repository matches the listing pattern or read path", async () => {
  const source = new R2Repository(bucketWithKeys([]));
  const multi = new MultiRepository(undefined, { pages: source });
  multi.setResolver(new Resolver({ pages: { type: "markdown", pattern: "p/*.md", schema: {} } }));

  await expect(multi.listFiles("other/*.md")).rejects.toThrow("no repository found for pattern: other/*.md");
  await expect(multi.readFile("other/a.md")).rejects.toThrow("no repository found for path: other/a.md");
});

it("removes files and directories through the write repository", async () => {
  const keys = ["p/a.md", "p/dir/b.md", "p/dir2/c.md"];
  const readBucket = bucketWithKeys([...keys]);
  const writeBucket = bucketWithKeys([...keys]);
  const fallback = new R2Repository(readBucket);
  const multi = new MultiRepository(fallback, undefined, new R2Repository(writeBucket));

  await multi.removeFile("p/a.md");
  await multi.removeDir("p/dir");

  expect(writeBucket.keys).toEqual(["p/dir2/c.md"]);
  expect(readBucket.keys).toEqual(keys);
});

it("removes an R2 directory with repeated trailing slashes", async () => {
  const bucket = bucketWithKeys(["dir/a.md", "dir2/b.md"]);

  await new R2Repository(bucket).removeDir("dir///");

  expect(bucket.keys).toEqual(["dir2/b.md"]);
});

it.each([
  ["docs/blog/p.md", false, "default"],
  ["docs/blog/p.md", true, "blog-repo"],
  ["docs/sub/x.md", false, "docs-repo"],
])("routes %s with a dedicated blog repository set to %s", async (file, dedicatedBlog, expected) => {
  const fallback = new R2Repository(bucketWithKeys(["default/" + file]), "default");
  const docs = new R2Repository(bucketWithKeys(["docs-repo/" + file]), "docs-repo");
  const blog = new R2Repository(bucketWithKeys(["blog-repo/" + file]), "blog-repo");
  const multi = new MultiRepository(fallback, dedicatedBlog ? { docs, blog } : { docs });
  multi.setResolver(new Resolver({
    docs: { type: "markdown", pattern: "docs/*.md", schema: {} },
    blog: { type: "markdown", pattern: "docs/blog/*.md", schema: {} },
  }));

  await expect(multi.readFile(file)).resolves.toBe(expected + "/" + file);
});

it.each([
  { docsPattern: "docs/**/*.md", dedicated: "docs", blogRepo: "default", other: "docs/x/y.md", otherRepo: "docs" },
  { docsPattern: "docs/*.md", dedicated: "blog", blogRepo: "blog", other: "docs/a.md", otherRepo: "default" },
  { docsPattern: "docs/**/*.md", dedicated: "both", blogRepo: "blog", other: "docs/x/y.md", otherRepo: "docs" },
  { docsPattern: "docs/*.md", dedicated: "both", blogRepo: "blog", other: "docs/a.md", otherRepo: "docs" },
])("routes direct reads in definition order with $docsPattern and dedicated $dedicated", async ({
  docsPattern, dedicated, blogRepo, other, otherRepo,
}) => {
  const file = "docs/blog/p.md";
  const repository = (prefix: string) =>
    new R2Repository(bucketWithKeys([`${prefix}/${file}`, `${prefix}/${other}`]), prefix);
  const docs = { type: "markdown", pattern: docsPattern, schema: {} };
  const blog = { type: "markdown", pattern: "docs/blog/*.md", schema: {} };

  for (const reverse of [false, true]) {
    for (const queryFirst of [false, true]) {
      const sources = reverse ? { blog, docs } : { docs, blog };
      const multi = new MultiRepository(repository("default"), {
        ...(dedicated !== "blog" && { docs: repository("docs") }),
        ...(dedicated !== "docs" && { blog: repository("blog") }),
      });
      const sql = defineStaticQL({ sources })({ repository: multi });
      if (queryFirst) await sql.from("blog").exec();

      const context = `reverse=${reverse}, queryFirst=${queryFirst}`;
      const firstRepo = !reverse && docsPattern === "docs/**/*.md" ? "docs" : blogRepo;
      await expect(multi.readFile(file), context).resolves.toBe(`${firstRepo}/${file}`);
      await expect(multi.readFile(other), context).resolves.toBe(`${otherRepo}/${other}`);
    }
  }
});

it.each([
  { first: "docs/blog/p.md*", second: "docs/blog/p.md", file: "docs/blog/p.md", expected: "first" },
  { first: "docs/**/*.md", second: "docs/blog/p*.md", file: "docs/blog/post/p.md", expected: "first" },
  { first: "docs/*.md", second: "docs/**/*.md", file: "docs/blog/p.md", expected: "second" },
  { first: "docs/**/*.md", second: "docs/*.md", file: "docs/p.md", expected: "first" },
])("tries patternTest before the source listing match for $first and $second against $file", async ({ first, second, file, expected }) => {
  const multi = new MultiRepository(undefined, {
    first: new R2Repository(bucketWithKeys([`first/${file}`]), "first"),
    second: new R2Repository(bucketWithKeys([`second/${file}`]), "second"),
  });
  multi.setResolver(new Resolver({
    first: { type: "markdown", pattern: first, schema: {} },
    second: { type: "markdown", pattern: second, schema: {} },
  }));

  await expect(multi.readFile(file)).resolves.toBe(`${expected}/${file}`);
});

it("uses the first matching repository before a later exact match", async () => {
  const file = "docs/blog/p.md";
  const multi = new MultiRepository(undefined, {
    broad: new R2Repository(bucketWithKeys([`broad/${file}`]), "broad"),
    blog: new R2Repository(bucketWithKeys([`blog/${file}`]), "blog"),
  });
  multi.setResolver(new Resolver({
    broad: { type: "markdown", pattern: "docs/**/*.md", schema: {} },
    exact: { type: "markdown", pattern: file, schema: {} },
    blog: { type: "markdown", pattern: "docs/blog/*.md", schema: {} },
  }));

  await expect(multi.readFile(file)).resolves.toBe(`broad/${file}`);
});

it.each([false, true].flatMap((reverse) =>
  [false, true].flatMap((dedicatedDocs) =>
    [false, true].flatMap((dedicatedBlog) =>
      ["docs/**/*.md", "docs/*/*.md", "docs/blog/*.md", "docs/blog/post.md"].map((docsPattern) =>
        ({ reverse, dedicatedDocs, dedicatedBlog, docsPattern })
      )
    )
  )
))("uses named storage for save, exec and update ($docsPattern, order=$reverse, docs=$dedicatedDocs, blog=$dedicatedBlog)", async ({
  reverse, dedicatedDocs, dedicatedBlog, docsPattern,
}) => {
  const root = await mkdtemp(join(tmpdir(), "staticql-named-storage-"));
  try {
    const file = "docs/blog/post.md";
    const fallback = new FsRepository(join(root, "default"));
    const docs = new FsRepository(join(root, "docs"));
    const blog = new FsRepository(join(root, "blog"));
    const entries = [[fallback, "Default"], [docs, "Docs"], [blog, "Blog"]] as const;
    const write = (repo: FsRepository, title: string) =>
      repo.writeFile(file, `---\ntitle: ${title}\n---\n`);
    for (const [repo, title] of entries) await write(repo, title);

    const config = (pattern: string) => ({ type: "markdown", pattern, schema: {}, index: { title: {} } });
    const sources = reverse
      ? { blog: config("docs/blog/*.md"), docs: config(docsPattern) }
      : { docs: config(docsPattern), blog: config("docs/blog/*.md") };
    const multi = new MultiRepository(fallback, {
      ...(dedicatedDocs && { docs }), ...(dedicatedBlog && { blog }),
    });
    const sql = defineStaticQL({ sources })({ repository: multi });
    const slug = Resolver.getSlugFromPath(docsPattern, file);
    const expected = [
      { source: "docs", slug, title: dedicatedDocs ? "Docs" : "Default" },
      { source: "blog", slug: "post", title: dedicatedBlog ? "Blog" : "Default" },
    ];
    await sql.saveIndexes();
    const check = async (suffix: string) => {
      for (const { source, slug, title } of expected) {
        const result = await sql.from<SourceRecord, "title">(source).where("title", "eq", title + suffix).exec();
        expect(result.data).toMatchObject([{ slug, title: title + suffix }]);
      }
    };
    await check("");
    for (const [repo, title] of entries) await write(repo, title + "Updated");
    await sql.getIndexer().updateIndexesForFiles(expected.map(({ source, slug, title }) => ({
      source, slug, status: "M", oldFields: { title }, fields: { title: title + "Updated" },
    })));
    await check("Updated");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("isolates cached named reads and shares aliases of the same storage", async () => {
  const file = "p/a.md";
  const fallback = new R2Repository(bucketWithKeys(["default/" + file]), "default");
  const dedicated = new R2Repository(bucketWithKeys(["dedicated/" + file]), "dedicated");
  const multi = new MultiRepository(fallback, { a: dedicated, alias: dedicated });
  const cached = new CachedRepository(multi, new InMemoryCacheProvider());
  const read = vi.spyOn(dedicated, "readFile");
  const scoped = (name: string) => cached.forSource?.(name) ?? cached;
  await expect(scoped("a").readFile(file)).resolves.toBe("dedicated/" + file);
  await expect(scoped("b").readFile(file)).resolves.toBe("default/" + file);
  await expect(scoped("alias").readFile(file)).resolves.toBe("dedicated/" + file);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(["fetch", "script"])("lists matching patterns by source through MultiRepository and cached %s views", async (kind) => {
  const files = new Map([
    ["index/en.slug/_index.jsonl", JSON.stringify({ v: "english", ref: { english: {} } })],
    ["index/ja.slug/_index.jsonl", JSON.stringify({ v: "japanese", ref: { japanese: {} } })],
    ["index/en.slug/_prefixes.jsonl", ""],
    ["index/ja.slug/_prefixes.jsonl", ""],
  ]);
  const script = new ScriptRepository("file:///mock/");
  for (const [path, data] of files) script.register(path, data);
  const remote = kind === "fetch" ? new FetchRepository("/") : script;
  const cached = new CachedRepository(remote, new InMemoryCacheProvider());
  const multi = new MultiRepository(new R2Repository(bucketWithKeys(["p/local.json"])), { en: cached, ja: cached });
  const pattern = "p/*.json";
  const source = { type: "json", pattern, schema: {} };
  const en = multi.forSource("en");
  const ja = multi.forSource("ja");
  multi.setResolver(new Resolver({ en: source, ja: source }));
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    new Response(files.get(url.slice(1)), { status: files.has(url.slice(1)) ? 200 : 404 })));
  try {
    await expect(en.listFiles(pattern)).resolves.toEqual(["p/english.json"]);
    await expect(ja.listFiles(pattern)).resolves.toEqual(["p/japanese.json"]);
    await expect(ja.listFiles(pattern)).resolves.toEqual(["p/japanese.json"]);
    await expect(remote.listFiles(pattern)).resolves.toEqual(["p/english.json"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("removes stale gzip indexes even when a source matches every path", async () => {
  const root = await mkdtemp(join(tmpdir(), "staticql-multi-gzip-"));
  try {
    const repository = new FsRepository(root);
    const sql = defineStaticQL({ sources: {
      notes: { type: "markdown", pattern: "*", schema: {} },
      pages: { type: "json", pattern: "p/*.json", schema: {}, index: { title: {} } },
    } })({ defaultRepository: repository, sourceRepositories: {
      notes: new R2Repository(bucketWithKeys(["note"])),
    } });
    await repository.writeFile("p/a.json", '{"title":"cat"}');
    await sql.saveIndexes();
    const index = "index/pages.title/0063/_index.jsonl";
    await repository.writeFile(index + ".gz", gzipSync(await repository.readFile(index)));
    await repository.writeFile("p/a.json", '{"title":"car"}');
    await sql.getIndexer().updateIndexesForFiles([
      { source: "pages", slug: "a", status: "M", fields: { title: "car" }, oldFields: { title: "cat" } },
    ]);
    await expect(repository.exists(index + ".gz")).resolves.toBe(false);
    expect(await repository.readFile(index)).toContain('"v":"car"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["", "site"])("lists R2 paths with an extension exactly under %j", async (prefix) => {
  const key = (path: string) => prefix ? prefix + "/" + path : path;
  const bucket = bucketWithKeys(["p/home.mdx", "p/home.md/sub", "p/host", "p/hosts"].map(key));
  const repository = new R2Repository(bucket, prefix);
  await expect(repository.listFiles("p/home.md")).resolves.toEqual(["p/home.md/sub"]);
  await repository.removeFile("p/home.md/sub");
  await expect(repository.listFiles("p/home.md")).resolves.toEqual([]);
  await expect(repository.listFiles("p/ho")).resolves.toEqual(["p/home.mdx", "p/host", "p/hosts"]);
  await expect(repository.listFiles("p/host")).resolves.toEqual(["p/host"]);
});
