import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SourceConfigResolver as Resolver } from "../src/SourceConfigResolver.js";
import { FsRepository } from "../src/repository/FsRepository.js";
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
  const empty = new R2Repository(bucketWithKeys([]));
  const resolver = new Resolver({ p: { type: "json", pattern: "p/*.json", schema: {} } });
  const multi = new MultiRepository(fallback, { p: empty });
  multi.setResolver(resolver);
  await expect(multi.listFiles("p/*.json")).resolves.toEqual(["p/a.json"]);

  const list = vi.spyOn(empty, "listFiles");
  const same = new MultiRepository(empty, { p: empty });
  same.setResolver(resolver);
  await expect(same.listFiles("p/*.json")).resolves.toEqual([]);
  expect(list).toHaveBeenCalledTimes(1);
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
