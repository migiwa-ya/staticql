import { expect, it, vi } from "vitest";
import { defineStaticQL, type DiffEntry, type StaticQLConfig } from "../src/index.js";
import type { SourceRecord } from "../src/types.js";
import { fileDiff, indexRows, inWorkspace, source, writeJson } from "./property-fixture.js";

const config: StaticQLConfig = { sources: {
  p: {
    ...source("p/*.json"),
    customIndex: { tags: {}, "g.name": {} },
    relations: { g: { type: "belongsTo", to: "t", localKey: "parent", foreignKey: "slug" } },
  },
  t: source("t/*.json", { name: {} }),
} };

const targets = { "t/one.json": { name: "N" }, "t/two.json": { name: "Q" } };

const sparseCases = [
  { status: "A", shape: "fields only", fields: true, oldFields: false,
    raw: ["alias", "keep", "new", "old"], related: ["alias", "keep", "N", "old"] },
  { status: "A", shape: "oldFields only", fields: false, oldFields: true,
    raw: ["keep", "new"], related: ["keep", "N"] },
  { status: "A", shape: "neither", fields: false, oldFields: false,
    raw: ["keep", "new", "old"], related: ["keep", "N", "old"] },
  { status: "A", shape: "both", fields: true, oldFields: true,
    raw: ["alias", "keep", "new"], related: ["alias", "keep", "N"] },
  { status: "M", shape: "fields only", fields: true, oldFields: false,
    raw: ["alias", "keep", "new", "old"], related: ["alias", "keep", "N", "old"] },
  { status: "M", shape: "oldFields only", fields: false, oldFields: true,
    raw: ["keep", "new"], related: ["keep", "N"] },
  { status: "M", shape: "neither", fields: false, oldFields: false,
    raw: ["keep", "new", "old"], related: ["keep", "N", "old"] },
  { status: "M", shape: "both", fields: true, oldFields: true,
    raw: ["alias", "keep", "new"], related: ["alias", "keep", "N"] },
] as const;

it.each(sparseCases)("$status with $shape merges article and related values", async (test) => inWorkspace(async (repo) => {
  const repository = repo("sparse");
  const warn = vi.fn();
  const sql = defineStaticQL(config)({ repository, options: { logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } } });
  await writeJson(repository, {
    ...targets, "p/a.json": { tags: ["old"], parent: "two" }, "p/b.json": { tags: ["old"], parent: "two" },
  });
  await sql.saveIndexes({ "p.tags": () => ["keep", "new"], "p.g.name": () => ["keep", "old"] });
  await writeJson(repository, {
    "p/a.json": { tags: ["new"], parent: "one" }, "p/b.json": { tags: ["new"], parent: "one" },
  });
  await sql.getIndexer().updateIndexesForFiles(["a", "b"].map((slug): DiffEntry => ({
    status: test.status, source: "p", slug,
    ...(test.fields ? { fields: { tags: ["alias", "new"], "g.name": ["alias"] } } : {}),
    ...(test.oldFields ? { oldFields: { tags: ["old", "new"], "g.name": ["old"] } } : {}),
  })));
  expect(await indexRows(repository, "p.tags")).toEqual(test.raw.flatMap((value) =>
    ["a", "b"].map((slug) => JSON.stringify([value, slug, slug]))).sort());
  expect(await indexRows(repository, "p.g.name")).toEqual(test.related.flatMap((value) =>
    ["a", "b"].map((slug) => JSON.stringify([value, value === "N" ? "one" : slug, slug]))).sort());
  expect(warn.mock.calls).toEqual(["tags", "g.name"].map((field) =>
    [`[IndexBuilder] Cannot update custom index "p.${field}": no callback`]));
}));

it.each([
  { name: "old-only", before: { tags: ["old"] }, after: { tags: ["new"] },
    diff: { status: "M", oldFields: { tags: ["old"] } }, rows: [["new", "a", "a"]], term: "old", hits: [] },
  { name: "new-computed", before: undefined, after: { tags: ["new"] },
    diff: { status: "A", fields: { tags: ["alias"] } }, rows: [["alias", "a", "a"], ["new", "a", "a"]], term: "new", hits: ["a"] },
] as const)("$name", async ({ before, after, diff, rows, term, hits }) => inWorkspace(async (repo) => {
  const repository = repo("raw");
  const sql = defineStaticQL(config)({ repository });
  const path = "p/a.json";
  await writeJson(repository, { ...targets, ...(before ? { [path]: before } : { "p/b.json": {} }) });
  await sql.saveIndexes();
  await writeJson(repository, { [path]: after });
  await sql.getIndexer().updateIndexesForFiles([{ source: "p", slug: "a", ...diff }]);
  expect(await indexRows(repository, "p.tags")).toEqual(rows.map((row) => JSON.stringify(row)));
  expect((await sql.from<SourceRecord, "tags">("p").where("tags", "eq", term).exec()).data.map(({ slug }) => slug)).toEqual(hits);
}));

it.each([
  { name: "rel-add", path: "p/a.json", before: undefined, after: { parent: "one" }, value: "N", kept: false },
  { name: "rel-mod", path: "p/a.json", before: { parent: "two" }, after: { parent: "one" }, value: "N", kept: false },
  { name: "rel-target", path: "t/one.json", before: { name: "N" }, after: { name: "N2" }, value: "N2", kept: true },
] as const)("$name", async ({ path, before, after, value, kept }) => inWorkspace(async (repo) => {
  const repository = repo("related");
  const warn = vi.fn();
  const sql = defineStaticQL(config)({ repository, options: { logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } } });
  await writeJson(repository, {
    ...targets, "p/b.json": {}, ...(kept && { "p/a.json": { parent: "one" } }), ...(before && { [path]: before }),
  });
  await sql.saveIndexes(kept ? { "p.g.name": (row) => row.slug === "a" ? "keep" : undefined } : undefined);
  await writeJson(repository, { [path]: after });
  await sql.getIndexer().updateIndexesForFiles(await fileDiff<{ parent?: string; name?: string }>(config, path, before, after));
  const rows = [[value, "one", "a"]];
  if (kept) rows.push(["keep", "a", "a"]);
  expect(await indexRows(repository, "p.g.name")).toEqual(rows.map((row) => JSON.stringify(row)));
  expect((await sql.from<SourceRecord, "g.name">("p").where("g.name", "eq", value).exec()).data.map(({ slug }) => slug)).toEqual(["a"]);
  expect(warn).not.toHaveBeenCalled();
}));

it("skip-validation validates a later array before skipping it", async () => inWorkspace(async (repo) => {
  const repository = repo("invalid");
  const sql = defineStaticQL({ sources: { p: {
    ...source("p/*.json"), schema: { type: "object", required: ["name"] },
  } } })({ repository });
  await writeJson(repository, { "p/a.json": { name: "A" }, "p/z.json": [{ slug: "c" }] });
  await expect(sql.saveIndexes()).rejects.toThrow("Missing required field: 'p.name'");
}));

it.each(["article", "target", "sparse target"] as const)("resolves old relation values when %s shares the target slug", async (changed) => inWorkspace(async (repo) => {
  const repository = repo("shared-slug");
  const sql = defineStaticQL(config)({ repository });
  await writeJson(repository, { ...targets, "p/one.json": { parent: "one" } });
  await sql.saveIndexes({ "p.g.name": () => "keep" });
  if (changed === "article") {
    await writeJson(repository, { "p/one.json": { parent: "two" } });
    await sql.getIndexer().updateIndexesForFiles([{ status: "A", source: "p", slug: "one" }]);
  } else {
    await writeJson(repository, { "t/one.json": { name: "Q" } });
    const diff = changed === "sparse target" ? [{ status: "M" as const, source: "t", slug: "one" }] :
      await fileDiff(config, "t/one.json", { name: "N" }, { name: "Q" });
    await sql.getIndexer().updateIndexesForFiles(diff);
  }
  expect(await indexRows(repository, "p.g.name")).toEqual([
    JSON.stringify(["Q", changed === "article" ? "two" : "one", "one"]),
    '["keep","one","one"]',
  ]);
}));
