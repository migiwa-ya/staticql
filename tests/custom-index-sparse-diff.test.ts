import { expect, it, vi } from "vitest";
import { defineStaticQL, type DiffEntry, type StaticQLConfig } from "../src/index.js";
import { extractDiff } from "../src/diff/extractDiff.js";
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

type RelationCase = {
  name: string;
  relation?: NonNullable<StaticQLConfig["sources"][string]["relations"]>[string];
  before?: Record<string, unknown>;
  edits: Record<string, unknown>;
  rows: string[][];
  queries: Record<string, string[]>;
  field?: "g" | "g.name";
  callback?: string;
  targetCallback?: boolean;
  extractArticleCallback?: boolean;
  manual?: DiffEntry[];
  warns?: boolean;
  targetIndex?: NonNullable<StaticQLConfig["sources"][string]["index"]>;
  missingTargetSlug?: boolean;
};

const bySlug = { type: "belongsTo", to: "t", localKey: "parent", foreignKey: "slug" } as const;
const byCode = { ...bySlug, foreignKey: "code" };
const through = { type: "hasManyThrough", through: "m", to: "t", sourceLocalKey: "parent",
  throughForeignKey: "owner", throughLocalKey: "dest", targetForeignKey: "code" } as const;
const alias: Record<string, unknown> = { "p/a.json": { parent: "b" }, "t/b.json": { name: "Old", note: "1" } };
const note = { "t/b.json": { name: "Old", note: "2" } };
const keep = { callback: "Keep", targetCallback: true, before: alias, edits: note,
  rows: [["Keep", "a", "a"], ["Old", "b", "a"]], queries: { Keep: ["a"], Old: ["a"] } };
const aliasLink = { "m/l.json": { owner: "b", dest: "b" } };
const order = { "p/a.json": { parent: ["x2", "x1"] },
  "t/a.json": { code: "x2", name: "Old" }, "t/b.json": { code: "x1", name: "Other" } };
const orderEdit = { "t/a.json": { code: "x2", name: "New" } };
const hasOne = { ...byCode, type: "hasOne" } as const;
const newName = { rows: [["New", "a", "a"]], queries: { Old: [], New: ["a"] } };
const noName = { rows: [], queries: { Old: [] } };
const nested = { ...byCode, foreignKey: "meta.code" };
const nestedFiles = { "p/a.json": { parent: "x" }, "t/a.json": { meta: { code: "x" }, name: "Old" } };
const nestedEdit = { "t/a.json": { meta: { code: "x" }, name: "New" } };
const unrelatedTarget = {
  callback: "Keep", targetIndex: { note: {} },
  before: { ...alias, "t/a.json": { name: "Keep" }, "t/b.json": { name: "Key", note: "1" } },
  edits: { "t/b.json": { name: "Key", note: "2" } },
  rows: [["Keep", "a", "a"], ["Key", "b", "a"]],
  queries: { Keep: ["a"], Key: ["a"] },
};
const missingTargetSlug = {
  before: { "p/a.json": { parent: "x" }, "t/a.json": { code: "x", name: "Old" } },
  targetIndex: { code: {} }, missingTargetSlug: true,
};

const relationCases: RelationCase[] = [
  { name: "alias-other-t", ...keep },
  { name: "fixed-without", ...keep, manual: [
    { source: "t", status: "M", slug: "b", fields: { slug: "b", note: ["2"] },
      oldFields: { slug: "b", note: ["1"] } },
  ] },
  { name: "alias-through-note", ...keep, before: { ...alias, ...aliasLink },
    relation: { ...through, targetForeignKey: "slug" } },
  { name: "alias-both", ...keep, edits: { ...note, "p/a.json": { parent: "b", title: "change" } }, warns: true },
  { name: "alias-batch", ...keep, before: { ...alias, "p/c.json": { parent: "b" } },
    rows: [...keep.rows, ["Keep", "c", "c"], ["Old", "b", "c"]], queries: { Keep: ["a", "c"], Old: ["a", "c"] } },
  { name: "order", relation: hasOne, before: order, edits: orderEdit, ...newName },
  { name: "order-delete", relation: hasOne, before: order, edits: { "t/a.json": undefined },
    rows: [["Other", "b", "a"]], queries: { Old: [], Other: ["a"] } },
  { name: "order-through", relation: { ...through, type: "hasOneThrough" }, edits: orderEdit, ...newName,
    before: { ...order, "m/k.json": { owner: "x1", dest: "x1" }, "m/l.json": { owner: "x2", dest: "x2" } } },
  { name: "target-bare-other", field: "g", edits: { "t/b.json": undefined },
    rows: [], queries: { "[object Object]": [] } },
  { name: "target-bare-same", field: "g", before: { "p/a.json": { parent: "a" }, "t/a.json": { name: "Old" } },
    edits: { "t/a.json": undefined }, rows: [], queries: { "[object Object]": [] } },
  { name: "nested", relation: nested, before: nestedFiles, edits: nestedEdit, ...newName },
  { name: "nested-delete", relation: nested, before: nestedFiles, edits: { "t/a.json": undefined }, ...noName },
  { name: "nested-through", relation: { ...through, targetForeignKey: "meta.code" }, edits: nestedEdit, ...newName,
    before: { ...nestedFiles, "m/l.json": { owner: "x", dest: "x" } } },
  { name: "link-change", relation: { ...through, throughLocalKey: "meta.dest" }, ...noName,
    before: { ...order, "p/a.json": { parent: "x" }, "t/a.json": { code: "x", name: "Old" },
      "m/l.json": { owner: "x", meta: { dest: "x" } } },
    edits: { "m/l.json": { owner: "x", meta: { dest: "y" } } } },
  { name: "nested-both", relation: nested, before: nestedFiles, ...newName,
    edits: { "p/a.json": { parent: "y" }, "t/a.json": { meta: { code: "y" }, name: "New" } } },
  { name: "alias-old", callback: "Old", edits: { "t/b.json": { name: "New", note: "1" } },
    rows: [["New", "b", "a"], ["Old", "a", "a"]], queries: { New: ["a"], Old: ["a"] } },
  { name: "alias-same", callback: "Old", extractArticleCallback: true,
    edits: { "p/a.json": { parent: "b", title: "A" } },
    rows: [["Old", "a", "a"], ["Old", "b", "a"]], queries: { Old: ["a"] } },
  ...(["belongsTo", "belongsToMany", "hasOne", "hasMany"] as const).map((type) => ({
    name: `${type}-key`, ...unrelatedTarget, relation: { ...bySlug, type },
  })),
  ...(["hasOneThrough", "hasManyThrough"] as const).map((type) => ({
    name: `${type}-key`, ...unrelatedTarget, relation: { ...through, type, targetForeignKey: "slug" },
    before: { ...unrelatedTarget.before, ...aliasLink },
  })),
  { name: "multi-article", ...unrelatedTarget, warns: true,
    before: { ...unrelatedTarget.before, "p/a.json": { parent: ["b", "c"] } },
    edits: { ...unrelatedTarget.edits, "p/a.json": { parent: ["c", "b", "b"], title: "Edited" } } },
  { name: "multi-article with sparse old fields", ...unrelatedTarget, warns: true,
    edits: { ...unrelatedTarget.edits, "p/a.json": { parent: "b", title: "Edited" } },
    manual: [
      { source: "t", slug: "b", status: "M", oldFields: { name: ["Key"] } },
      { source: "p", slug: "a", status: "M", oldFields: { title: [] } },
    ] },
  { name: "DA-target", ...newName,
    before: { "p/a.json": { parent: "a" }, "t/a.json": { name: "Old" } },
    edits: { "t/a.json": { name: "New" } },
    manual: [
      { source: "t", slug: "a", status: "D", fields: { name: ["Old"] } },
      { source: "t", slug: "a", status: "A", fields: { name: ["New"] } },
    ] },
  { name: "missing target slug index on rename", ...missingTargetSlug, ...newName,
    relation: byCode, edits: { "t/a.json": { code: "x", name: "New" } } },
  { name: "missing target slug index on through delete", ...missingTargetSlug, ...noName,
    relation: through, edits: { "t/a.json": undefined },
    before: { ...missingTargetSlug.before, "m/l.json": { owner: "x", dest: "x" } } },
];

it.each(relationCases)("$name updates rows by their origin", async ({
  name, relation = bySlug, before = alias, edits, rows, queries, field = "g.name",
  callback, targetCallback, extractArticleCallback, manual, warns, targetIndex, missingTargetSlug,
}) => inWorkspace(async (repo) => {
  const config: StaticQLConfig = { sources: {
    p: { ...source("p/*.json"), relations: { g: relation }, customIndex: { [field]: {} } },
    t: targetCallback ? { ...source("t/*.json", { note: {} }), customIndex: { name: {} } } : source("t/*.json", targetIndex),
    ...("through" in relation ? { m: source("m/*.json") } : {}),
  } };
  const repository = repo(name);
  const warn = vi.fn();
  const sql = defineStaticQL(config)({ repository, options: { logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } } });
  const targetIndexers: Record<string, () => string> = targetCallback ? { "t.name": () => "Keep" } : {};
  const articleIndexers: Record<string, () => string> = callback === undefined ? {} : { "p.g.name": () => callback };
  await writeJson(repository, before);
  await sql.saveIndexes({ ...targetIndexers, ...articleIndexers });
  if (missingTargetSlug) await repository.removeDir("index/t.slug");
  const diff = manual ?? (await Promise.all(Object.entries(edits).map(([path, value]) =>
    fileDiff(config, path, before[path], value, {
      customIndexers: { ...targetIndexers, ...(extractArticleCallback && articleIndexers) },
    })))).flat();
  for (const [path, value] of Object.entries(edits)) {
    if (value === undefined) await repository.removeFile(path);
    else await writeJson(repository, { [path]: value });
  }
  await sql.getIndexer(targetIndexers).updateIndexesForFiles(diff);
  expect(await indexRows(repository, `p.${field}`)).toEqual(rows.map((row) => JSON.stringify(row)).sort());
  for (const [term, hits] of Object.entries(queries)) {
    const { data } = await sql.from<SourceRecord, typeof field>("p").where(field, "eq", term).exec();
    expect(data.map(({ slug }) => slug).sort()).toEqual(hits);
  }
  expect(warn.mock.calls).toEqual(warns ? [['[IndexBuilder] Cannot update custom index "p.g.name": no callback']] : []);
}));

it.each([
  { name: "AD-only", order: "AD", array: false, computed: false },
  { name: "DA-only", order: "DA", array: false, computed: false },
  { name: "AD-only-array", order: "AD", array: true, computed: false },
  { name: "DA-only-array", order: "DA", array: true, computed: false },
  { name: "DA-calc", order: "DA", array: false, computed: true },
  { name: "AD-calc-new", order: "AD", array: false, computed: true },
] as const)("$name replaces the old custom index rows", async ({ name, order, array, computed }) => inWorkspace(async (repo) => {
  const path = array ? "p.json" : "p/a.json";
  const config: StaticQLConfig = { sources: { p: {
    ...source(array ? path : "p/*.json"), customIndex: { tags: {} },
  } } };
  const repository = repo(name);
  const sql = defineStaticQL(config)({ repository });
  const before = computed ? { title: "Old" } : { tags: ["Old"] };
  const after = computed ? { title: "New" } : { tags: ["New"] };
  const customIndexers = computed ? { "p.tags": (row: SourceRecord) => row.title } : undefined;
  const oldFile = array ? [{ slug: "a", ...before }] : before;
  const newFile = array ? [{ slug: "a", ...after }] : after;
  await writeJson(repository, { [path]: oldFile });
  await sql.saveIndexes(customIndexers);
  const removed = await fileDiff(config, path, oldFile, undefined, { customIndexers });
  const added = await fileDiff(config, path, undefined, newFile, { customIndexers });
  await writeJson(repository, { [path]: newFile });
  await sql.getIndexer().updateIndexesForFiles(order === "AD" ? [...added, ...removed] : [...removed, ...added]);
  expect(await indexRows(repository, "p.tags")).toEqual(['["New","a","a"]']);
  expect((await sql.from<SourceRecord, "tags">("p").where("tags", "eq", "Old").exec()).data.map(({ slug }) => slug)).toEqual([]);
  expect((await sql.from<SourceRecord, "tags">("p").where("tags", "eq", "New").exec()).data.map(({ slug }) => slug)).toEqual(["a"]);
}));

it.each(["DA", "AD"])("moves an element between array files whose diff yields %s", async (order) => inWorkspace(async (repo) => {
  const config: StaticQLConfig = { sources: { p: { ...source("p/*.json"), customIndex: { tags: {} } } } };
  const repository = repo("array-move");
  const sql = defineStaticQL(config)({ repository });
  const before: Record<string, unknown> = {
    "p/a.json": [], "p/b.json": [{ slug: "a", tags: ["Old"] }, { slug: "b", tags: ["Other"] }],
  };
  const after: Record<string, unknown> = {
    "p/a.json": [{ slug: "a", tags: ["New"] }], "p/b.json": [{ slug: "b", tags: ["Other"] }],
  };
  await writeJson(repository, before);
  await sql.saveIndexes();
  const paths = order === "DA" ? ["p/b.json", "p/a.json"] : ["p/a.json", "p/b.json"];
  const diff = await extractDiff({
    config, baseDir: ".", baseRef: "before", headRef: "after",
    diffProvider: {
      diffLines: async () => paths.map((path) => ({ status: "M", path })),
      gitShow: async (ref, path) => JSON.stringify((ref === "before" ? before : after)[path]),
    },
  });
  expect(diff.map(({ status, slug }) => [status, slug])).toEqual(order === "DA" ? [["D", "a"], ["A", "a"]] : [["A", "a"], ["D", "a"]]);
  await writeJson(repository, after);
  await sql.getIndexer().updateIndexesForFiles(diff);
  expect(await indexRows(repository, "p.tags")).toEqual(['["New","a","a"]', '["Other","b","b"]']);
  expect((await sql.from<SourceRecord, "tags">("p").where("tags", "eq", "Old").exec()).data.map(({ slug }) => slug)).toEqual([]);
  expect((await sql.from<SourceRecord, "tags">("p").where("tags", "eq", "New").exec()).data.map(({ slug }) => slug)).toEqual(["a"]);
}));
