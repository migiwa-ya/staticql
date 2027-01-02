import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { defineStaticQL, StaticQLConfig } from "../src/index.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { FetchRepository } from "../src/repository/FetchRepository.js";
import { MultiRepository } from "../src/repository/MultiRepository.js";
import { NotFoundError } from "../src/repository/errors.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import { readJsonlStream, readListStream } from "../src/utils/stream.js";

const roots: string[] = [];
const source = (name: string) => ({
  type: "json" as const,
  pattern: `${name}/*.json`,
  schema: { type: "object" },
  index: { name: { indexDepth: 2 as const } },
});
const config = { sources: { s: source("s") } };

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(settings: StaticQLConfig = config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-index-update-"));
  roots.push(root);
  const repository = new FsRepository(root);
  for (const name of Object.keys(settings.sources)) fs.mkdirSync(path.join(root, name));
  const sql = defineStaticQL(settings)({ repository });
  return { root, repository, sql };
}

function snapshot(root: string, relative = "index"): Record<string, string> {
  const dir = path.join(root, relative);
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(relative, entry.name);
    return entry.isDirectory()
      ? Object.entries(snapshot(root, name))
      : [[name, fs.readFileSync(path.join(root, name), "utf8")]];
  }));
}

async function expectFull(root: string, sql: ReturnType<typeof fixture>["sql"]) {
  const incremental = snapshot(root);
  fs.rmSync(path.join(root, "index"), { recursive: true, force: true });
  await sql.saveIndexes();
  expect(incremental).toEqual(snapshot(root));
}

const aIndex = "index/s.name/0061/_index.jsonl";

it("A1 splits legacy rows, replaces refs and keeps pages bounded", async () => {
  const { root, repository } = fixture();
  for (const slug of ["a", "b", "c"]) await repository.writeFile(`s/${slug}.json`, '{"name":"a","target":"t"}');
  const settings: StaticQLConfig = { sources: {
    s: { ...source("s"), index: { "rel.name": {} }, relations: {
      rel: { type: "hasMany", to: "t", localKey: "target", foreignKey: "slug" },
    } },
    t: source("t"),
  } };
  fs.mkdirSync(path.join(root, "t"));
  await repository.writeFile("t/t.json", '{"name":"a"}');
  const related = defineStaticQL(settings)({ repository });
  await related.saveIndexes();
  const file = "index/s.rel.name/0061/_index.jsonl";
  const lines = (await repository.readFile(file)).split("\n").map((line) => JSON.parse(line));
  await repository.writeFile(file, JSON.stringify({
    ...lines[0], ref: { a: {}, ...lines.find((line) => line.ref.b).ref },
  }));
  await related.getIndexer().updateIndexesForFiles(["c", "a"].map((slug) => ({ status: "A", source: "s", slug })));
  const refs: string[] = [];
  for await (const line of related.getIndexer().readForwardPrefixIndexLines("index/s.rel.name", 1)) {
    refs.push(...Object.keys(line.ref));
  }
  expect(refs).toEqual(["a"]);
  await expectFull(root, related);
});

it("A2 orders tied rows by slug regardless of file listing order", async () => {
  const { repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { "rel.name": {} }, relations: {
      rel: { type: "hasMany", to: "t", localKey: "target", foreignKey: "slug" },
    } },
    t: source("t"),
  } });
  await repository.writeFile("s/a.json", '{"target":"t"}');
  await repository.writeFile("s/z.json", '{"target":"t"}');
  await repository.writeFile("t/t.json", '{"name":"a"}');
  const listFiles = repository.listFiles.bind(repository);
  vi.spyOn(repository, "listFiles").mockImplementation((pattern) =>
    pattern === "s/*.json" ? Promise.resolve(["s/z.json", "s/a.json"]) : listFiles(pattern)
  );
  await sql.saveIndexes();
  const raw = await repository.readFile("index/s.rel.name/0061/_index.jsonl");
  expect(raw.split("\n").map((line) => Object.keys(JSON.parse(line).ref)[0])).toEqual(["a", "z"]);
});

it("A2 keeps relation refs byte-identical when target listing order differs", async () => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { "rel.name": {} }, relations: {
      rel: { type: "hasMany", to: "t", localKey: "key", foreignKey: "key" },
    } },
    t: source("t"),
  } });
  await repository.writeFile("t/a.json", '{"key":"same","name":"a"}');
  await repository.writeFile("t/z.json", '{"key":"same","name":"z"}');
  const listFiles = repository.listFiles.bind(repository);
  vi.spyOn(repository, "listFiles").mockImplementation((pattern) =>
    pattern === "t/*.json" ? Promise.resolve(["t/z.json", "t/a.json"]) : listFiles(pattern)
  );
  await sql.saveIndexes();
  await repository.writeFile("s/one.json", '{"key":"same"}');
  await sql.getIndexer().updateIndexesForFiles([{ status: "A", source: "s", slug: "one" }]);
  await expectFull(root, sql);
});

it.each(["", "a", "ab"])("A3 preserves other indexes after deleting %j", async (removed) => {
  const { root, repository, sql } = fixture();
  for (const [i, name] of ["", "a", "ab"].entries()) await repository.writeFile(`s/${i}.json`, JSON.stringify({ name }));
  await sql.saveIndexes();
  const slug = String(["", "a", "ab"].indexOf(removed));
  await repository.removeFile(`s/${slug}.json`);
  await sql.getIndexer().updateIndexesForFiles([{ status: "D", source: "s", slug, fields: { name: removed } }]);
  if (removed === "ab") expect(await repository.exists("index/s.name/0061/0062")).toBe(false);
  await expectFull(root, sql);
});

it("A3 keeps object-store prefixes by file existence and removes the empty root dictionary", async () => {
  const { root, repository, sql } = fixture();
  const exists = repository.exists.bind(repository);
  vi.spyOn(repository, "exists").mockImplementation((name) => name.endsWith(".jsonl") ? exists(name) : Promise.resolve(false));
  const removeDir = vi.spyOn(repository, "removeDir").mockResolvedValue();
  for (const [slug, name] of [["one", "a"], ["two", "ab"]]) await repository.writeFile(`s/${slug}.json`, JSON.stringify({ name }));
  const indexer = sql.getIndexer();
  await indexer.save();
  for (const [slug, name] of [["one", "a"], ["two", "ab"]]) {
    await repository.removeFile(`s/${slug}.json`);
    await indexer.updateIndexesForFiles([{ status: "D", source: "s", slug, fields: { name } }]);
    await expectFull(root, sql);
  }
  expect(removeDir).not.toHaveBeenCalled();
});

async function splitRepositoryFixture() {
  const read = fixture();
  const write = fixture();
  await read.repository.writeFile("s/one.json", '{"name":"a"}');
  await read.repository.writeFile("s/two.json", '{"name":"ab"}');
  await read.sql.saveIndexes();
  const exists = read.repository.exists.bind(read.repository);
  vi.spyOn(read.repository, "listFiles").mockResolvedValue([]);
  vi.spyOn(read.repository, "exists").mockImplementation((file) =>
    file.endsWith(".jsonl") ? exists(file) : Promise.resolve(true)
  );
  const repository = new MultiRepository(read.repository, undefined, write.repository);
  return {
    read,
    write,
    indexer: defineStaticQL(config)({ repository }).getIndexer(),
  };
}

it("A3 preserves local sibling and descendant indexes with stale split-repository reads", async () => {
  const { read, write, indexer } = await splitRepositoryFixture();
  for (const [file, raw] of Object.entries(snapshot(read.root))) {
    await write.repository.writeFile(file, raw);
  }
  const descendant = "index/s.name/0061/0062/_index.jsonl";
  const sibling = "index/local.slug/_index.jsonl";
  await write.repository.writeFile(sibling, "local index");

  await indexer.updateIndexesForFiles([{ status: "D", source: "s", slug: "one", fields: { name: "a" } }]);

  expect(await write.repository.exists(aIndex)).toBe(false);
  expect(await write.repository.readFile(descendant)).toBe(await read.repository.readFile(descendant));
  expect(await write.repository.readFile(sibling)).toBe("local index");
});

it.each(["ENOENT", "NotFoundError"])("A3 accepts %s when the write-side index is already absent", async (kind) => {
  const { write, indexer } = await splitRepositoryFixture();
  if (kind === "NotFoundError") {
    vi.spyOn(write.repository, "removeFile").mockImplementation(async (file) => {
      throw new NotFoundError(file);
    });
  }
  const touched = await indexer.updateIndexesForFiles([
    { status: "D", source: "s", slug: "one", fields: { name: "a" } },
  ]);
  expect(touched).toContain(aIndex);
});

it("A3 propagates other write-side index deletion failures", async () => {
  const { write, indexer } = await splitRepositoryFixture();
  const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
  vi.spyOn(write.repository, "removeFile").mockRejectedValue(error);
  await expect(indexer.updateIndexesForFiles([
    { status: "D", source: "s", slug: "one", fields: { name: "a" } },
  ])).rejects.toBe(error);
});

it("A4 refreshes source records and tree walks on a reused Indexer", async () => {
  const { root, repository, sql } = fixture();
  const indexer = sql.getIndexer();
  await repository.writeFile("s/one.json", '{"name":"x"}');
  await indexer.save();
  await indexer.findIndexLines("s", "name", "x");
  for (const [oldName, name] of [["x", "y"], ["y", "z"]]) {
    await repository.writeFile("s/one.json", JSON.stringify({ name }));
    await indexer.updateIndexesForFiles([{ status: "M", source: "s", slug: "one", oldFields: { name: oldName }, fields: { name } }]);
  }
  await expectFull(root, sql);
});

it("A4 refreshes a cached tree walk at the start of save and update", async () => {
  const { repository, sql } = fixture();
  const indexer = sql.getIndexer();
  const values = async () => {
    const result: string[] = [];
    for await (const line of indexer.readForwardPrefixIndexLines("index/s.name")) result.push(line.v);
    return result;
  };
  await repository.writeFile("s/one.json", '{"name":"a"}');
  await indexer.save();
  expect(await values()).toEqual(["a"]);
  await repository.writeFile("s/two.json", '{"name":"b"}');
  await indexer.save();
  expect(await values()).toEqual(["a", "b"]);
  await repository.writeFile("s/three.json", '{"name":"c"}');
  await sql.saveIndexes();
  await indexer.updateIndexesForFiles([]);
  expect(await values()).toEqual(["a", "b", "c"]);
});

it.each(["direct", "through start", "through middle"])("A5 accepts an absent key at %s", async (stage) => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { "rel.name": {} }, relations: {
      rel: stage === "direct"
        ? { type: "hasMany", to: "t", localKey: "owner", foreignKey: "slug" }
        : { type: "hasManyThrough", through: "m", to: "t", sourceLocalKey: "owner",
            throughForeignKey: "owner", throughLocalKey: "target", targetForeignKey: "slug" },
    } },
    m: { ...source("m"), index: { owner: {} } },
    t: source("t"),
  } });
  await repository.writeFile("m/link.json", '{"owner":"key"}');
  await repository.writeFile("t/target.json", '{"name":"target"}');
  await sql.saveIndexes();
  await repository.writeFile("s/one.json", stage === "through middle" ? '{"owner":"key"}' : "{}");
  await sql.getIndexer().updateIndexesForFiles([{ status: "A", source: "s", slug: "one" }]);
  await expectFull(root, sql);
});

it.each([true, false])("A6 cleans up touched gzip files with gzip enabled=%s", async (gzip) => {
  const { root, repository } = fixture();
  await repository.writeFile("s/one.json", '{"name":"a"}');
  await repository.writeFile("s/two.json", '{"name":"b"}');
  await repository.writeFile("config.json", JSON.stringify(config));
  const run = (...flags: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "cli/generate-index.ts", path.join(root, "config.json"), root, ...flags], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  };
  run();
  expect(await repository.exists(aIndex + ".gz")).toBe(true);
  const orphan = "index/s.name/0064/_index.jsonl.gz";
  await repository.writeFile(orphan, "stale");
  await repository.writeFile("s/one.json", '{"name":"c"}');
  await repository.writeFile("diff.json", JSON.stringify([
    { status: "M", source: "s", slug: "one", fields: { name: "c" }, oldFields: { name: "a" } },
  ]));
  run("--incremental", `--diff-file=${path.join(root, "diff.json")}`, ...(gzip ? [] : ["--no-gzip"]));
  expect(await repository.exists(aIndex + ".gz")).toBe(false);
  expect(await repository.exists(orphan)).toBe(true);
  expect(await repository.exists("index/s.name/0062/_index.jsonl.gz")).toBe(true);
  expect(await repository.exists("index/s.name/_prefixes.jsonl.gz")).toBe(gzip);
  if (gzip) {
    for (const file of (await repository.listFiles("index/")).filter((file) => file.endsWith(".jsonl"))) {
      const compressed = fs.readFileSync(path.join(root, file + ".gz"));
      expect(gunzipSync(compressed).toString(), file).toBe(await repository.readFile(file));
    }
  }
});

it("A7 uses source-specific custom values and includes ordinary values in refs", async () => {
  const { repository, sql } = fixture({ sources: {
    s: { ...source("s"), customIndex: { name: {} } },
    t: { ...source("t"), customIndex: { name: {} } },
  } });
  await repository.writeFile("s/one.json", "{}");
  await repository.writeFile("t/two.json", '{"name":"real"}');
  const indexer = sql.getIndexer({ "t.name": () => "custom-t", "s.name": () => "other-s" });
  await indexer.save();
  const [s] = await indexer.findExactIndexLines("s", "name", "other-s");
  const [t] = await indexer.findExactIndexLines("t", "name", "custom-t");
  expect(s.ref.one.name).toEqual(["006f"]);
  expect(t.ref.two.name).toEqual(["0072", "0063"]);
});

it("A7 removes both previous value prefixes when a custom field also exists on the record", async () => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), customIndex: { name: {} } },
  } });
  const custom = { "s.name": (record: { code?: string }) => record.code };
  await repository.writeFile("s/one.json", '{"name":"old","code":"custom"}');
  const indexer = sql.getIndexer(custom);
  await indexer.save();
  await repository.writeFile("s/one.json", '{"name":"new","code":"updated"}');
  await indexer.updateIndexesForFiles([
    { status: "M", source: "s", slug: "one", oldFields: { name: "custom" }, fields: { name: "updated" } },
  ]);
  const incremental = snapshot(root);
  fs.rmSync(path.join(root, "index"), { recursive: true, force: true });
  await indexer.save();
  expect(incremental).toEqual(snapshot(root));
});

it("A8 stringifies numeric and boolean custom values and skips nulls", async () => {
  const { repository, sql } = fixture({ sources: {
    s: { ...source("s"), customIndex: { values: {} } },
  } });
  await repository.writeFile("s/one.json", "{}");
  const indexer = sql.getIndexer({ "s.values": () => [42, false, null, undefined] });
  await indexer.save();
  expect((await indexer.findExactIndexLines("s", "values", "42"))[0].ref.one.values).toEqual(["0034", "0066"]);
  expect(await indexer.findExactIndexLines("s", "values", "false")).toHaveLength(1);
  expect(await indexer.findExactIndexLines("s", "values", "null")).toEqual([]);
});

function openStream(raw: string, cancel = vi.fn()) {
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(raw)); },
    cancel,
  });
}

it("A9 cancels the first-prefix lookup and a partial index page", async () => {
  const { repository, sql } = fixture();
  const prefixCancel = vi.fn();
  const indexCancel = vi.fn();
  const root = "index/s.name";
  vi.spyOn(repository, "exists").mockImplementation(async (file) => file === aIndex);
  vi.spyOn(repository, "openFileStream").mockImplementation(async (file) => {
    if (file === root + "/_prefixes.jsonl") return openStream("0061\n", prefixCancel);
    if (file === aIndex) return openStream('{"v":"a","vs":"one","ref":{"one":{}}}\n'.repeat(2000), indexCancel);
    throw new NotFoundError(file);
  });
  for await (const _ of sql.getIndexer().readForwardPrefixIndexLines(root, 1)) { /* consume page */ }
  expect(prefixCancel).toHaveBeenCalledOnce();
  expect(indexCancel).toHaveBeenCalledOnce();
});

it("A9 cancels list iteration and preserves a JSON error if cancellation fails", async () => {
  const cancelList = vi.fn();
  for await (const _ of readListStream(openStream("one\ntwo\n", cancelList).getReader(), new TextDecoder())) break;
  const cancelJson = vi.fn(() => { throw new Error("cancel failed"); });
  const invalid = readJsonlStream(openStream("invalid\n", cancelJson).getReader(), new TextDecoder());
  await expect(invalid.next()).rejects.toBeInstanceOf(SyntaxError);
  expect(cancelList).toHaveBeenCalledOnce();
  expect(cancelJson).toHaveBeenCalledOnce();
});

it("A10 skips array files with the object listed first", async () => {
  const { repository, sql } = fixture();
  await repository.writeFile("s/one.json", '{"name":"a"}');
  await repository.writeFile("s/group.json", '[{"slug":"two","name":"ab"}]');
  vi.spyOn(repository, "listFiles").mockResolvedValue(["s/one.json", "s/group.json"]);
  const indexer = sql.getIndexer();
  await indexer.save();
  expect(await indexer.findExactIndexLines("s", "name", "ab")).toHaveLength(0);
  expect(await indexer.findExactIndexLines("s", "name", "a")).toHaveLength(1);
});

it("updates a numeric YAML slug with a custom index", async () => {
  const config: StaticQLConfig = { sources: {
    s: { ...source("s"), type: "yaml", pattern: "s.yaml", customIndex: { k: {} } },
  } };
  const { root, repository, sql } = fixture(config);
  const custom = { "s.k": (row: { slug: string; name: string }) => row.slug + row.name };
  const before = "- slug: 1\n  name: x\n";
  const after = "- slug: 1\n  name: y\n";
  await repository.writeFile("s.yaml", before);
  await sql.saveIndexes(custom);
  await repository.writeFile("s.yaml", after);
  const diff = await extractDiff({
    baseRef: "base", headRef: "head", baseDir: root, config, customIndexers: custom,
    diffProvider: {
      diffLines: async () => [{ status: "M", path: "s.yaml" }],
      gitShow: async (rev) => rev === "base" ? before : after,
    },
  });
  await sql.getIndexer(custom).updateIndexesForFiles(diff);
  const incremental = snapshot(root);
  fs.rmSync(path.join(root, "index"), { recursive: true });
  await sql.saveIndexes(custom);
  expect(diff.map((entry) => entry.slug)).toEqual(["1"]);
  expect(incremental).toEqual(snapshot(root));
});

it("removes every old row for M without oldFields and D without fields", async () => {
  const { root, repository, sql } = fixture();
  await repository.writeFile("s/a.json", '{"name":["xa","xb"]}');
  await repository.writeFile("s/b.json", '{"name":"xa"}');
  await repository.writeFile("s/c.json", '{"name":"xa"}');
  await sql.saveIndexes();
  await repository.writeFile("s/a.json", '{"name":"y"}');
  await repository.removeFile("s/b.json");
  await sql.getIndexer().updateIndexesForFiles([
    { status: "M", source: "s", slug: "a", fields: { name: "y" } },
    { status: "D", source: "s", slug: "b" },
  ]);
  await expectFull(root, sql);
});

it("indexes propagated articles with custom callbacks after resolving relations", async () => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { "rel.name": {} }, customIndex: { k: {} }, relations: {
      rel: { type: "hasOne", to: "t", localKey: "target", foreignKey: "slug" },
    } },
    t: source("t"),
  } });
  const custom = { "s.k": (row: { rel: { name: string } }) => "K" + row.rel.name };
  await repository.writeFile("s/a.json", '{"target":"a"}');
  await repository.writeFile("t/a.json", '{"name":"x"}');
  await sql.saveIndexes(custom);
  await repository.writeFile("t/a.json", '{"name":"y"}');
  await sql.getIndexer(custom).updateIndexesForFiles([
    { status: "M", source: "t", slug: "a", fields: { name: "y" }, oldFields: { name: "x" } },
  ]);
  const incremental = snapshot(root);
  fs.rmSync(path.join(root, "index"), { recursive: true });
  await sql.saveIndexes(custom);
  expect(incremental).toEqual(snapshot(root));
});

it.each(["direct", "through"])("allows a slug-keyed %s relation without children", async (kind) => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { "rel.name": {} }, relations: {
      rel: kind === "direct"
        ? { type: "hasMany", to: "t", localKey: "slug", foreignKey: "owner" }
        : { type: "hasManyThrough", through: "m", to: "t", sourceLocalKey: "slug",
            throughForeignKey: "owner", throughLocalKey: "target", targetForeignKey: "slug" },
    } },
    t: source("t"),
    m: source("m"),
  } });
  await repository.writeFile("s/a.json", "{}");
  await repository.writeFile("t/a.json", '{"owner":"a","name":"x"}');
  await repository.writeFile("m/a.json", '{"owner":"a","target":"a"}');
  await sql.saveIndexes();
  await repository.writeFile("s/b.json", "{}");
  await sql.getIndexer().updateIndexesForFiles([{ status: "A", source: "s", slug: "b" }]);
  await expectFull(root, sql);
});

it("removes gzip siblings of deleted index files", async () => {
  const { repository, sql } = fixture();
  await repository.writeFile("s/a.json", '{"name":"a"}');
  await sql.saveIndexes();
  await repository.writeFile(aIndex + ".gz", "gzip sibling");
  await repository.removeFile("s/a.json");
  await sql.getIndexer().updateIndexesForFiles([
    { status: "D", source: "s", slug: "a", fields: { name: "a" } },
  ]);
  await expect(repository.exists(aIndex + ".gz")).resolves.toBe(false);
});

it("invalidates rewritten rows and prefix dictionaries for gzip-preferred readers", async () => {
  const { root, repository, sql } = fixture();
  const dictionary = "index/s.name/_prefixes.jsonl";
  await repository.writeFile("s/one.json", '{"name":["a","b"]}');
  await repository.writeFile("s/two.json", '{"name":"a"}');
  await repository.writeFile("s/three.json", '{"name":"a"}');
  await sql.saveIndexes();
  for (const file of [aIndex, dictionary]) {
    await repository.writeFile(file + ".gz", gzipSync(await repository.readFile(file)));
  }

  const remote = new FetchRepository("/", { preferGzip: true });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const file = path.join(root, decodeURIComponent(String(input)));
    if (!fs.existsSync(file)) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(file));
  });
  const remoteIndexer = () => defineStaticQL(config)({ repository: remote }).getIndexer();
  const search = async () => (await remoteIndexer().findExactIndexLines("s", "name", "a"))
    .flatMap(({ ref }) => Object.keys(ref)).sort();

  try {
    expect(await search()).toEqual(["one", "three", "two"]);
    expect(await remote.readFile(dictionary)).toBe("0061\n0062");
    await repository.writeFile("s/one.json", '{"name":["a","c"]}');
    await repository.writeFile("s/two.json", '{"name":"c"}');
    const exists = vi.spyOn(repository, "exists");
    await sql.getIndexer().updateIndexesForFiles([
      { status: "M", source: "s", slug: "one" },
      { status: "M", source: "s", slug: "two" },
    ]);

    expect.soft(await search()).toEqual(["one", "three"]);
    expect.soft(await remote.readFile(dictionary)).toBe("0061\n0063");
    for (const file of [aIndex, dictionary]) {
      expect.soft(exists.mock.calls.filter(([checked]) => checked === file + ".gz")).toHaveLength(1);
      expect.soft(fs.existsSync(path.join(root, file + ".gz"))).toBe(false);
    }
  } finally {
    fetch.mockRestore();
  }
});

it("skips empty directory cleanup if the repository cannot list directories", async () => {
  const { repository, sql } = fixture();
  await repository.writeFile("s/a.json", '{"name":"a"}');
  await sql.saveIndexes();
  await repository.removeFile("s/a.json");
  const list = vi.spyOn(repository, "listFiles").mockRejectedValue(new Error("glob only"));
  try {
    await expect(sql.getIndexer().updateIndexesForFiles([
      { status: "D", source: "s", slug: "a", fields: { name: "a" } },
    ])).resolves.toContain(aIndex);
    await expect(repository.exists(aIndex)).resolves.toBe(false);
  } finally {
    list.mockRestore();
  }
});

it.each(["propagated", "M", "A", "D"] as const)(
  "X1-1 handles %s custom index rows without callbacks", async (change) => {
    const warn = vi.fn();
    const settings: StaticQLConfig = { sources: {
      s: { ...source("s"), index: { name: {}, "rel.name": {} }, customIndex: { k: { indexDepth: 2 } }, relations: {
        rel: { type: "hasOne", to: "t", localKey: "target", foreignKey: "slug" },
      } },
      t: source("t"),
    } };
    const { root, repository } = fixture(settings);
    const sql = defineStaticQL(settings)({ repository, options: { logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } } });
    const custom = { "s.k": (row: { code: string | string[] }) => row.code };
    for (const slug of ["one", "two"]) {
      await repository.writeFile(`s/${slug}.json`, '{"name":"old","target":"a","code":"keep"}');
    }
    await repository.writeFile("t/a.json", '{"name":"old"}');
    await sql.saveIndexes(custom);

    if (change === "propagated") {
      await repository.writeFile("t/a.json", '{"name":"new"}');
      await sql.getIndexer().updateIndexesForFiles([{ status: "M", source: "t", slug: "a" }]);
    } else if (change === "D") {
      await repository.removeFile("s/one.json");
      await sql.getIndexer().updateIndexesForFiles([{ status: "D", source: "s", slug: "one" }]);
    } else {
      const code = change === "A" ? ["fresh", "keep"] : "keep";
      await repository.writeFile("s/one.json", JSON.stringify({ name: "new", target: "a", code }));
      await repository.writeFile("s/two.json", '{"name":"new","target":"a","code":"keep"}');
      await sql.getIndexer().updateIndexesForFiles([
        { status: change, source: "s", slug: "one", ...(change === "A" ? { fields: { k: "fresh" } } : {}) },
        { status: "M", source: "s", slug: "two", ...(change === "A" ? { fields: { k: "keep" } } : {}) },
      ]);
    }
    const incremental = snapshot(root);
    fs.rmSync(path.join(root, "index"), { recursive: true });
    await sql.saveIndexes(custom);
    expect(incremental).toEqual(snapshot(root));
    const warns = change === "M" || change === "A";
    expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
    if (warns) expect(warn.mock.calls[0].join(" ")).toMatch(/s\.k.*no callback/i);
  }
);

it("X1-2 writes an empty CLI manifest after the last deletion", async () => {
  const { root, repository, sql } = fixture();
  const configFile = path.join(root, "config.json");
  const manifest = "staticql-manifest.json";
  const run = (...flags: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "cli/generate-index.ts",
      configFile, root, "--manifest", ...flags], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  };
  await repository.writeFile("config.json", JSON.stringify(config));
  await repository.writeFile("s/one.json", '{"name":"a"}');
  run();
  expect(JSON.parse(await repository.readFile(manifest))).toContain(aIndex);
  await repository.removeFile("s/one.json");
  await repository.writeFile("diff.json", JSON.stringify([{ status: "D", source: "s", slug: "one" }]));
  run("--incremental", `--diff-file=${path.join(root, "diff.json")}`);
  expect(fs.existsSync(path.join(root, "index"))).toBe(false);
  expect(JSON.parse(await repository.readFile(manifest))).toEqual([]);
  await expectFull(root, sql);
});

it("X1-5 gives custom callbacks the same raw-free records as a full build", async () => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), customIndex: { k: {} }, relations: {
      rel: { type: "hasOne", to: "t", localKey: "target", foreignKey: "slug" },
    } },
    t: source("t"),
  } });
  const custom = { "s.k": (row: { raw?: string; rel: { raw?: string } }) =>
    row.raw || row.rel.raw ? "with raw" : "without raw" };
  await repository.writeFile("t/a.json", '{"name":"target"}');
  await repository.writeFile("s/one.json", '{"name":"old","target":"a"}');
  await sql.saveIndexes(custom);
  await repository.writeFile("s/one.json", '{"name":"new","target":"a"}');
  await sql.getIndexer(custom).updateIndexesForFiles([{ status: "M", source: "s", slug: "one" }]);
  const incremental = snapshot(root);
  fs.rmSync(path.join(root, "index"), { recursive: true });
  await sql.saveIndexes(custom);
  expect(incremental).toEqual(snapshot(root));
});

it("X1 reads a shared slug index file once per update", async () => {
  const { root, repository, sql } = fixture();
  const slugs = ["one", "other"];
  for (const slug of slugs) await repository.writeFile(`s/${slug}.json`, '{"name":"old"}');
  await sql.saveIndexes();
  for (const slug of slugs) await repository.writeFile(`s/${slug}.json`, '{"name":"new"}');
  const open = vi.spyOn(repository, "openFileStream");
  const read = vi.spyOn(repository, "readFile");
  await sql.getIndexer().updateIndexesForFiles(slugs.map((slug) => ({ status: "M", source: "s", slug })));
  const slugFile = "index/s.slug/006f/_index.jsonl";
  const reads = [...open.mock.calls, ...read.mock.calls].filter(([file]) => file === slugFile);
  expect(reads).toHaveLength(1);
  await expectFull(root, sql);
});

it.each([
  { remaining: "README.txt", names: ["a"], deleted: "one" },
  { remaining: "_index.jsonl", names: ["a", "ab"], deleted: "two" },
  { remaining: "_prefixes.jsonl", names: ["a", "ab"], deleted: "one" },
])("X4-1 preserves a directory containing $remaining", async ({ remaining, names, deleted }) => {
  const { repository, sql } = fixture();
  const dir = "index/s.name/0061";
  await repository.writeFile("s/one.json", JSON.stringify({ name: names[0] }));
  if (names[1]) await repository.writeFile("s/two.json", JSON.stringify({ name: names[1] }));
  await sql.saveIndexes();

  if (remaining === "README.txt") {
    await repository.writeFile(`${dir}/README.txt`, "user file");
  } else {
    const listFiles = repository.listFiles.bind(repository);
    vi.spyOn(repository, "listFiles").mockImplementation((pattern) =>
      pattern === dir ? Promise.resolve([]) : listFiles(pattern)
    );
  }
  const removeDir = vi.spyOn(repository, "removeDir");
  await repository.removeFile(`s/${deleted}.json`);
  await sql.getIndexer().updateIndexesForFiles([{ status: "D", source: "s", slug: deleted }]);

  expect(removeDir).not.toHaveBeenCalledWith(dir);
  await expect(repository.exists(`${dir}/${remaining}`)).resolves.toBe(true);
});

it.each([
  ["EACCES", Object.assign(new Error("permission denied"), { code: "EACCES" })],
  ["an error without a code", new Error("deletion failed")],
  ["a thrown string", "deletion failed"],
] as const)("X4-2 propagates %s unchanged", async (_kind, error) => {
  const { write, indexer } = await splitRepositoryFixture();
  vi.spyOn(write.repository, "removeFile").mockRejectedValue(error);

  await expect(indexer.updateIndexesForFiles([
    { status: "D", source: "s", slug: "one" },
  ])).rejects.toBe(error);
});

it("X4-2 accepts ENOENT from removeFile", async () => {
  const { write, indexer } = await splitRepositoryFixture();
  const removeFile = vi.spyOn(write.repository, "removeFile")
    .mockRejectedValue(Object.assign(new Error("already absent"), { code: "ENOENT" }));

  await expect(indexer.updateIndexesForFiles([
    { status: "D", source: "s", slug: "one" },
  ])).resolves.toContain(aIndex);
  expect(removeFile).toHaveBeenCalledWith(aIndex);
});

it("X4-3 returns all changed index files and excludes unchanged prefix dictionaries", async () => {
  const { root, repository, sql } = fixture();
  for (const [slug, name] of [["one", "ab"], ["two", "ac"], ["three", "zz"], ["four", "mx"]]) {
    await repository.writeFile(`s/${slug}.json`, JSON.stringify({ name }));
  }
  await sql.saveIndexes();
  const before = snapshot(root);
  for (const slug of ["one", "three"]) await repository.removeFile(`s/${slug}.json`);
  for (const [slug, name] of [["five", "ad"], ["six", "mx"], ["seven", "qx"]]) {
    await repository.writeFile(`s/${slug}.json`, JSON.stringify({ name }));
  }

  const touched = await sql.getIndexer().updateIndexesForFiles([
    { status: "D", source: "s", slug: "one" },
    { status: "D", source: "s", slug: "three" },
    { status: "A", source: "s", slug: "five" },
    { status: "A", source: "s", slug: "six" },
    { status: "A", source: "s", slug: "seven" },
  ]);

  const after = snapshot(root);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((file) => before[file] !== after[file]);
  expect(touched.sort()).toEqual(changed.sort());

  const unchanged = "index/s.name/006d/_prefixes.jsonl";
  expect(before[unchanged]).toBe("0078");
  expect(after[unchanged]).toBe(before[unchanged]);
  expect(touched).not.toContain(unchanged);
  await expectFull(root, sql);
});

it("X4-5 matches a full build after D and A share depth-two index files", async () => {
  const { root, repository, sql } = fixture({ sources: {
    s: { ...source("s"), index: { slug: { indexDepth: 2 }, name: { indexDepth: 2 } } },
  } });
  for (const [slug, name] of [["ab-drop", "alpine"], ["ab-keep", "alphabet"], ["ab-stay", "alphabet"]]) {
    await repository.writeFile(`s/${slug}.json`, JSON.stringify({ name }));
  }
  await sql.saveIndexes();
  await repository.removeFile("s/ab-drop.json");
  await repository.writeFile("s/ab-add.json", '{"name":"alphabet"}');

  await sql.getIndexer().updateIndexesForFiles([
    { status: "D", source: "s", slug: "ab-drop" },
    { status: "A", source: "s", slug: "ab-add" },
  ]);

  await expectFull(root, sql);
});

it("Y9 reads only the changed article among 2,000 articles", async () => {
  const { repository: articles } = fixture();
  const { repository } = fixture();
  const sql = defineStaticQL(config)({
    repository: new MultiRepository(repository, { s: articles }),
  });
  const changed = "s/1000.json";
  for (let i = 0; i < 2_000; i++) {
    await articles.writeFile(`s/${i}.json`, '{"name":"old"}');
  }
  await sql.saveIndexes();
  await articles.writeFile(changed, '{"name":"new"}');

  const read = vi.spyOn(articles, "readFile");
  const open = vi.spyOn(articles, "openFileStream");
  const list = vi.spyOn(articles, "listFiles");
  const exists = vi.spyOn(articles, "exists");
  const indexer = sql.getIndexer();
  await indexer.updateIndexesForFiles([{ status: "M", source: "s", slug: "1000" }]);

  const reads = [...read.mock.calls, ...open.mock.calls].map(([file]) => file);
  expect.soft(reads).toHaveLength(1);
  expect(reads[0]).toBe(changed);
  expect.soft(list).not.toHaveBeenCalled();
  expect.soft(exists).toHaveBeenCalledExactlyOnceWith(changed);
  expect(await indexer.findExactIndexLines("s", "name", "new"))
    .toMatchObject([{ ref: { "1000": expect.anything() } }]);
});

it.each(["M", "D"] as const)("Y9 skips unchanged malformed JSON on %s", async (status) => {
  const { repository, sql } = fixture();
  await repository.writeFile("s/a.json", '{"name":"old"}');
  await repository.writeFile("s/b.json", '{"name":"keep"}');
  await sql.saveIndexes();
  await repository.writeFile("s/b.json", "{");
  if (status === "M") await repository.writeFile("s/a.json", '{"name":"new"}');
  else await repository.removeFile("s/a.json");

  const list = vi.spyOn(repository, "listFiles");
  const exists = vi.spyOn(repository, "exists");
  const read = vi.spyOn(repository, "readFile");
  const indexer = sql.getIndexer();
  await indexer.updateIndexesForFiles([{ status, source: "s", slug: "a" }]);

  expect(list).not.toHaveBeenCalledWith("s/*.json");
  expect(exists.mock.calls.filter(([file]) => file.startsWith("s/")))
    .toEqual(status === "M" ? [["s/a.json"]] : []);
  expect(read.mock.calls.filter(([file]) => file.startsWith("s/")))
    .toEqual(status === "M" ? [["s/a.json"]] : []);
  expect(await indexer.findExactIndexLines("s", "name", "old")).toHaveLength(0);
  expect(await indexer.findExactIndexLines("s", "name", "keep")).toHaveLength(1);
  expect(await indexer.findExactIndexLines("s", "name", "new")).toHaveLength(status === "M" ? 1 : 0);
});

it("Y9 uses the normal file read when the source existence probe throws", async () => {
  const { repository, sql } = fixture();
  await repository.writeFile("s/a.json", '{"name":"old"}');
  await sql.saveIndexes();
  await repository.writeFile("s/a.json", '{"name":"new"}');

  const exists = repository.exists.bind(repository);
  const probe = vi.spyOn(repository, "exists").mockImplementation(async (file) => {
    if (file === "s/a.json") throw new Error("existence unavailable");
    return exists(file);
  });
  const list = vi.spyOn(repository, "listFiles");
  const indexer = sql.getIndexer();
  await indexer.updateIndexesForFiles([{ status: "M", source: "s", slug: "a" }]);

  expect(probe).toHaveBeenCalledWith("s/a.json");
  expect(list).not.toHaveBeenCalledWith("s/*.json");
  expect(await indexer.findExactIndexLines("s", "name", "new")).toHaveLength(1);
});
