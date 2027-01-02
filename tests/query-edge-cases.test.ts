import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defineStaticQL, type StaticQLConfig } from "../src/index.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import type { DirectRelation, SourceRecord, ThroughRelation } from "../src/types.js";

let root: string;
let repository: FsRepository;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "staticql-query-edges-"));
  repository = new FsRepository(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const source = (name: string) => ({ type: "json", pattern: `${name}/*.json`, schema: {} });
const config: StaticQLConfig = {
  sources: { rows: { ...source("rows"), index: { rank: {}, group: {} } } },
};
const put = (name: string, slug: string, fields: object) =>
  repository.writeFile(`${name}/${slug}.json`, JSON.stringify(fields));
type QueryField = "slug" | "group" | "rank" | "title";
const slugs = (rows: SourceRecord[]) => rows.map(({ slug }) => slug);

it("rejects sorting by an unindexed field without filters and with a slug filter", async () => {
  await put("rows", "a", { title: "visible" });
  const sql = defineStaticQL(config)({ repository });
  await sql.saveIndexes();
  const query = () => sql.from<SourceRecord, QueryField>("rows").orderBy("title");
  await expect(query().exec()).rejects.toThrow("[rows] needs index: title");
  await expect(query().where("slug", "eq", "a").exec()).rejects.toThrow("[rows] needs index: title");
});

it("returns empty page information for an empty source and for a search with no matches", async () => {
  await mkdir(join(root, "rows"));
  const sql = defineStaticQL(config)({ repository });
  await sql.saveIndexes();
  const empty = {
    data: [],
    pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: undefined, endCursor: undefined },
  };
  await expect(sql.from<SourceRecord, QueryField>("rows").exec()).resolves.toStrictEqual(empty);
  await put("rows", "a", { group: "present" });
  await sql.saveIndexes();
  await expect(sql.from<SourceRecord, QueryField>("rows").where("group", "eq", "missing").exec()).resolves.toStrictEqual(empty);
});

async function orderingFixture() {
  const records = [
    ["a3", "same"], ["a1", "same"], ["a2", "same"], ["a0", "sand"], ["a4", undefined], ["a5", undefined],
  ] as const;
  for (const [slug, rank] of records) {
    await put("rows", slug, { rank, group: "all" });
  }
  const sql = defineStaticQL(config)({ repository });
  await sql.saveIndexes();
  return sql;
}

it.each([
  { direction: "asc", first: ["a1", "a2"], second: ["a3", "a0"], slugOrder: ["a0", "a1", "a2", "a3", "a4", "a5"] },
  { direction: "desc", first: ["a0", "a3"], second: ["a2", "a1"], slugOrder: ["a5", "a4", "a3", "a2", "a1", "a0"] },
] as const)("orders ties and walks filtered pages in $direction order", async ({ direction, first, second, slugOrder }) => {
  const sql = await orderingFixture();
  const query = () => sql.from<SourceRecord, QueryField>("rows").where("slug", "in", ["a5", "a3", "a2", "a0", "a4", "a1"]);
  const sorted = () => query().orderBy("rank", direction).pageSize(2);
  const head = await sorted().exec();
  const middle = await sorted().cursor(head.pageInfo.endCursor).exec();
  const tail = await sorted().cursor(middle.pageInfo.endCursor).exec();
  expect(slugs(head.data)).toEqual(first);
  expect(head.pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: false });
  expect(slugs(middle.data)).toEqual(second);
  expect(slugs(tail.data)).toEqual(["a4", "a5"]);
  expect(tail.pageInfo).toMatchObject({ hasNextPage: false, hasPreviousPage: true });
  expect(slugs((await sorted().cursor(middle.pageInfo.startCursor, "before").exec()).data)).toEqual(first);
  expect(slugs((await query().orderBy("slug", direction).exec()).data)).toEqual(slugOrder);
});

it("uses the first matching rank position for records with several ranks in one prefix", async () => {
  await put("rows", "a", { rank: ["same", "sand"] });
  await put("rows", "b", { rank: "sample" });
  const sql = defineStaticQL(config)({ repository });
  await sql.saveIndexes();
  const query = () => sql.from<SourceRecord, QueryField>("rows").where("slug", "in", ["b", "a"]);
  expect(slugs((await query().orderBy("rank", "asc").exec()).data)).toEqual(["a", "b"]);
  expect(slugs((await query().orderBy("rank", "desc").exec()).data)).toEqual(["a", "b"]);
});

it("puts rows missing from a partially published rank index after indexed rows", async () => {
  const sql = await orderingFixture();
  await repository.writeFile("index/rows.rank/0073/_index.jsonl",
    '{"v":"same","vs":"a2","ref":{"a2":{"slug":["0061"],"rank":["0073"]}}}\n');
  for (const selection of [["a3", "a1", "a2"], ["a2", "a3", "a1"]]) {
    const query = sql.from<SourceRecord, QueryField>("rows").where("slug", "in", selection).orderBy("rank");
    expect(slugs((await query.exec()).data)).toEqual(["a2", "a1", "a3"]);
  }
});

it("sorts an explicit slug selection when the published slug index is incomplete", async () => {
  const sql = await orderingFixture();
  await repository.removeFile("index/rows.slug/0061/_index.jsonl");
  const query = () => sql.from<SourceRecord, QueryField>("rows").where("slug", "in", ["a2", "a3", "a1"]);
  expect(slugs((await query().orderBy("slug", "asc").exec()).data)).toEqual(["a1", "a2", "a3"]);
  expect(slugs((await query().orderBy("slug", "desc").exec()).data)).toEqual(["a3", "a2", "a1"]);
});

it("does not advertise another page when exactly 300 rows fill a page", async () => {
  const ids = Array.from({ length: 300 }, (_, i) => `row-${String(i).padStart(3, "0")}`);
  for (const slug of ids) await put("rows", slug, {});
  const sql = defineStaticQL(config)({ repository });
  await sql.saveIndexes();
  const query = () => sql.from<SourceRecord, QueryField>("rows").pageSize(300);
  const forward = await query().exec();
  expect(slugs(forward.data)).toEqual(ids);
  expect(forward.pageInfo).toMatchObject({ hasPreviousPage: false, hasNextPage: false });
  const first = await query().cursor(undefined, "before").exec();
  expect(slugs(first.data)).toEqual(ids);
  expect(first.pageInfo).toMatchObject({ hasPreviousPage: false, hasNextPage: false });
  await expect(query().cursor(first.pageInfo.startCursor, "before").exec()).resolves.toStrictEqual({
    data: [],
    pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: undefined, endCursor: undefined },
  });
});

it("uses the changed rank and new cursor order after extracting and applying a file diff", async () => {
  const sql = await orderingFixture();
  const path = "rows/a3.json";
  const diff = await extractDiff({
    config, baseRef: "before", headRef: "after", baseDir: root,
    diffProvider: {
      async diffLines() { return [{ status: "M", path }]; },
      async gitShow(ref) {
        return ref === "before" ? '{"rank":"same","group":"all"}' : '{"rank":"first","group":"all"}';
      },
    },
  });
  expect(diff).toMatchObject([{
    status: "M", source: "rows", slug: "a3", oldFields: { rank: ["same"] }, fields: { rank: ["first"] },
  }]);
  await put("rows", "a3", { rank: "first", group: "all" });
  await sql.getIndexer().updateIndexesForFiles(diff);
  const query = () => sql.from<SourceRecord, QueryField>("rows").where("group", "eq", "all").orderBy("rank").pageSize(2);
  const first = await query().exec();
  expect(first.data.map(({ slug, rank }) => [slug, rank])).toEqual([["a3", "first"], ["a1", "same"]]);
  expect(slugs((await query().cursor(first.pageInfo.endCursor).exec()).data)).toEqual(["a2", "a0"]);
});

const direct = (type: DirectRelation["type"]): DirectRelation =>
  ({ type, to: "targets", localKey: "codes", foreignKey: "code" });
const through: ThroughRelation = {
  type: "hasManyThrough", through: "links", to: "targets", sourceLocalKey: "slug",
  throughForeignKey: "owner", throughLocalKey: "codes", targetForeignKey: "code",
};
const relations = {
  one: direct("hasOne"), many: direct("hasMany"), inverse: direct("belongsTo"),
  inverseMany: direct("belongsToMany"), viaMany: through,
  viaOne: { ...through, type: "hasOneThrough" } satisfies ThroughRelation,
};

it("returns scalar and array joins for missing, single and multiple targets", async () => {
  const sql = defineStaticQL({ sources: {
    rows: { ...source("rows"), relations }, links: source("links"), targets: source("targets"),
  } })({ repository });
  await put("targets", "a", { code: "blue" });
  await put("targets", "z", { code: "red" });
  await put("rows", "empty", { codes: ["missing"] });
  await put("rows", "single", { codes: ["blue"] });
  await put("rows", "several", { codes: ["red", "blue"] });
  await put("links", "single", { owner: "single", codes: ["blue"] });
  await put("links", "several", { owner: "several", codes: ["red", "blue"] });
  await sql.saveIndexes();
  const query = (direction: "asc" | "desc") => {
    const builder = sql.from<SourceRecord, QueryField>("rows").orderBy("slug", direction);
    for (const name of Object.keys(relations)) builder.join(name);
    return builder;
  };
  const shape = (row: SourceRecord) => ({
    one: row.one === null ? null : row.one.slug, many: slugs(row.many), inverse: slugs(row.inverse),
    inverseMany: slugs(row.inverseMany), viaOne: row.viaOne === null ? null : row.viaOne.slug,
    viaMany: slugs(row.viaMany),
  });
  const asc = await query("asc").exec();
  expect(asc.data.map(shape)).toEqual([
    { one: null, many: [], inverse: [], inverseMany: [], viaOne: null, viaMany: [] },
    { one: "z", many: ["z", "a"], inverse: ["a", "z"], inverseMany: ["a", "z"], viaOne: "z", viaMany: ["z", "a"] },
    { one: "a", many: ["a"], inverse: ["a"], inverseMany: ["a"], viaOne: "a", viaMany: ["a"] },
  ]);
  const desc = shape(await query("desc").find("several"));
  expect(desc.inverse).toEqual(["z", "a"]);
  expect(desc.inverseMany).toEqual(["z", "a"]);
});

it("orders sparse titles in through and inverse-many joins across pages", async () => {
  const sql = defineStaticQL({ sources: {
    rows: { ...source("rows"), index: { title: {} }, relations },
    links: { ...source("links"), index: { title: {} } },
    targets: { ...source("targets"), index: { title: {} } },
  } })({ repository });
  await put("rows", "a", { title: "Second", codes: ["z", "y", "x"] });
  await put("rows", "b", { title: "First", codes: ["y"] });
  await put("targets", "a", { code: "x" });
  await put("targets", "b", { code: "x", title: "" });
  await put("targets", "c", { code: "y", title: "Zoology" });
  await put("targets", "d", { code: "z", title: "Apple" });
  await put("links", "a", { owner: "a", codes: ["x"] });
  await put("links", "b", { owner: "a", codes: ["y"], title: "" });
  await put("links", "c", { owner: "a", codes: ["z"], title: "Third" });
  await put("links", "d", { owner: "b", codes: ["y"], title: "Fourth" });
  await sql.saveIndexes();

  // Joined arrays compare first-character index keys: "" < "0041" (A) < "005a" (Z) < missing.
  const expected = {
    asc: [["b", ["c"], ["c"]], ["a", ["c", "d", "b", "a"], ["b", "d", "c", "a"]]],
    desc: [["a", ["a", "b", "d", "c"], ["a", "c", "d", "b"]], ["b", ["c"], ["c"]]],
  };
  const summarize = ({ slug, viaMany, inverseMany }: SourceRecord) =>
    [slug, slugs(viaMany), slugs(inverseMany)];
  for (const direction of ["asc", "desc"] as const) {
    const query = () => sql.from<SourceRecord, QueryField>("rows").orderBy("title", direction)
      .join("viaMany").join("inverseMany");
    const both = await query().pageSize(2).exec();
    expect(both.data.map(summarize)).toEqual(expected[direction]);
    const first = await query().pageSize(1).exec();
    expect(first.data.map(summarize)).toEqual(expected[direction].slice(0, 1));
    expect(first.pageInfo.hasNextPage).toBe(true);
    const second = await query().pageSize(1).cursor(first.pageInfo.endCursor).exec();
    expect(second.data.map(summarize)).toEqual(expected[direction].slice(1));
    expect(second.pageInfo.hasNextPage).toBe(false);
  }
});

it("reports an unknown relation on an existing row without configured relations", async () => {
  const sql = defineStaticQL(config)({ repository });
  await put("rows", "a", {});
  await sql.saveIndexes();
  await expect(sql.from<SourceRecord, QueryField>("rows").join("unknown").find("a")).rejects.toThrow("Unknown relation: unknown");
});
