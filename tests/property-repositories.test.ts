import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { defineStaticQL } from "../src/index.js";
import type { SourceRecord } from "../src/types.js";
import { prefetch } from "../src/prefetch.js";
import { InMemoryCacheProvider } from "../src/cache/InMemoryCacheProvider.js";
import { CachedRepository } from "../src/repository/CachedRepository.js";
import { FetchRepository } from "../src/repository/FetchRepository.js";
import { MultiRepository } from "../src/repository/MultiRepository.js";
import { R2Repository, type R2Bucket } from "../src/repository/R2Repository.js";
import { ScriptRepository } from "../src/repository/ScriptRepository.js";
import { indexFiles, inWorkspace, seeded, source, writeJson } from "./property-fixture.js";

const cached = (repository: ConstructorParameters<typeof CachedRepository>[0]) =>
  new CachedRepository(repository, new InMemoryCacheProvider());

function makeBucket(files: Record<string, string>): R2Bucket {
  return {
    async get(key) {
      if (!Object.hasOwn(files, key)) return null;
      const response = new Response(files[key]);
      return {
        body: response.body!,
        text: () => response.text(),
        arrayBuffer: () => response.arrayBuffer(),
      };
    },
    async list({ prefix = "" } = {}) {
      return { objects: Object.keys(files).filter((key) => key.startsWith(prefix)).map((key) => ({ key })) };
    },
    async delete() { throw new Error("Unexpected delete"); },
    async put() { throw new Error("Unexpected write"); },
  };
}

it.each([["plain", 611], ["cached", 612]] as const)(
  "isolates overlapping MultiRepository sources (%s, seed %i)", async (mode, seed) => inWorkspace(async (repo) => {
    const pick = seeded(seed);
    const fallback = repo("fallback");
    const docs = repo("docs");
    const blog = repo("blog");
    const shared = "docs/blog/日本.json";
    const docsFiles = [shared, `docs/${pick(["a", "😀"])}.json`];
    const blogFiles = [shared, `docs/blog/${pick(["b", "c"])}.json`];
    const records = (name: string, files: string[]) =>
      Object.fromEntries(files.map((path) => [path, { name: name + path }]));
    await writeJson(docs, records("docs:", docsFiles));
    await writeJson(blog, records("blog:", blogFiles));
    await writeJson(fallback, records("fallback:", [shared, "docs/blog/leak.json"]));
    const entries = [
      ["docs", source("docs/*.json", { name: {} })],
      ["blog", source(pick(["docs/blog/*.json", "docs/**/*.json"]), { name: {} })],
    ] as const;
    const config = { sources: Object.fromEntries(seed % 2 ? entries : [...entries].reverse()) };
    const open = () => {
      const multi = new MultiRepository(fallback, { docs, blog });
      return defineStaticQL(config)({ repository: mode === "cached" ? cached(multi) : multi });
    };
    await open().saveIndexes();
    for (const [name, files] of [["docs", docsFiles], ["blog", blogFiles]] as const) {
      const sql = open();
      const filtered = await sql.from<SourceRecord, "name">(name).where("name", "startsWith", name + ":").exec();
      const all = await sql.from<SourceRecord>(name).exec();
      const expected = files.map((path) => name + ":" + path).sort();
      expect(all.data.map((row) => row.name).sort(), `${name}: list ${files}`).toEqual(expected);
      expect(filtered.data.map((row) => row.name).sort(), `${name}: startsWith ${name}:`).toEqual(expected);
    }
  })
);

it("matches Fs across storage backends and after offline prefetch (seed 3125)", async () => inWorkspace(async (repo) => {
  const pick = seeded(3125);
  const fs = repo("fs");
  const values = ["", "日本", "😀", 10, 2];
  const articles = Object.fromEntries(values.map((value, i) => [
    `p/${i}.json`, { value, empty: "", rank: pick(values) },
  ]));
  const config = { sources: { p: source("p/*.json", { value: { indexDepth: 3 }, empty: {}, rank: {} }) } };
  const open = (repository: ConstructorParameters<typeof CachedRepository>[0]) => defineStaticQL(config)({ repository });
  await writeJson(fs, articles);
  await open(fs).saveIndexes();
  const indexes = await indexFiles(fs);
  const files = { ...indexes, ...Object.fromEntries(Object.entries(articles).map(([path, row]) => [path, JSON.stringify(row)])) };
  const script = new ScriptRepository("file:///property/", { absence: "manifest" });
  for (const [path, text] of Object.entries(files)) script.register(path, text);
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", {
    createElement: () => ({}),
    head: { appendChild(node: HTMLScriptElement) {
      expect(node.src).toBe("file:///property/manifest.js");
      script.registerManifest(Object.keys(files));
      node.onload?.(new Event("load"));
    } },
  });
  const packed = Object.fromEntries(Object.entries(indexes).map(([path, text]) =>
    [path + ".gz", Uint8Array.from(gzipSync(text))]
  ));
  const request = vi.fn(async (url: string) => {
    const path = decodeURIComponent(url.slice("/property/".length));
    const body = packed[path] ?? files[path];
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
  });
  vi.stubGlobal("fetch", request);
  try {
    const check = async (repository: ConstructorParameters<typeof CachedRepository>[0], backend: string) => {
      const sql = open(repository);
      const query = () => sql.from<SourceRecord, "slug" | "value" | "empty" | "rank">("p");
      const results = [];
      for (const [step, q] of [
        ["by slug", query().where("slug", "in", Object.keys(articles).map((_, i) => String(i)))],
        ["empty prefix", query().where("empty", "startsWith", "")],
        ["emoji match", query().where("value", "eq", "😀")],
        ["Japanese match", query().where("value", "eq", "日本")],
        ["empty match", query().where("value", "eq", "")],
        ["members sorted", query().where("value", "in", ["日本", "10", "2"]).orderBy("rank", "desc")],
      ] as const) {
        try {
          results.push((await q.exec()).data.map(({ raw, ...row }) => row));
        } catch (cause) {
          throw new Error(`${backend}: ${step}`, { cause });
        }
      }
      return results;
    };
    const expected = await check(fs, "Fs");
    const rows = Object.entries(articles).map(([path, row]) => ({ slug: path.slice(2, -5), ...row }));
    const matching = (term: string) => rows.filter(({ value }) => value === term);
    const members = rows.filter(({ value }) => ["日本", "10", "2"].includes(String(value)))
      .sort((a, b) => {
        const left = String(a.rank);
        const right = String(b.rank);
        return left < right ? 1 : left > right ? -1 : Number(b.slug) - Number(a.slug);
      });
    const fromInput = [rows, rows, matching("😀"), matching("日本"), matching(""), members];
    expect(expected, "Fs and input").toEqual(fromInput);
    for (const [name, repository] of [
      ["Fetch", new FetchRepository("/property/")],
      ["Fetch+gzip", new FetchRepository("/property/", { preferGzip: true })],
      ["R2", new R2Repository(makeBucket(files))],
      ["R2 prefix", new R2Repository(makeBucket(Object.fromEntries(
        Object.entries(files).map(([path, text]) => ["site/" + path, text])
      )), "site")],
      ["Script", script],
    ] as const) {
      const results = await check(repository, name);
      expect(results, name).toEqual(expected);
      expect(results, name).toEqual(fromInput);
    }
    expect(request.mock.calls.some(([url]) => url.endsWith(".gz"))).toBe(true);
    const offline = cached(new FetchRepository("/property/"));
    await prefetch(offline, Object.keys(files));
    request.mockClear().mockRejectedValue(new Error("offline"));
    const offlineResults = await check(offline, "Cached+prefetch");
    expect(offlineResults).toEqual(expected);
    expect(offlineResults).toEqual(fromInput);
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
}));
