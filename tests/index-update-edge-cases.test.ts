import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defineStaticQL, type DiffEntry, type StaticQLConfig } from "../src/index.js";
import type { SourceRecord } from "../src/types.js";
import { FsRepository } from "../src/repository/FsRepository.js";

const roots: string[] = [];
const jsonSource = (name: string) => ({
  type: "json" as const, pattern: `${name}/*.json`, schema: {}, index: { name: {} },
});

function setup(config: StaticQLConfig) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-update-edges-"));
  roots.push(root);
  const repository = new FsRepository(root);
  const sql = defineStaticQL(config)({ repository });
  const write = (file: string, value: unknown) => repository.writeFile(file, JSON.stringify(value));
  async function matches(source: string, field: string, value: string) {
    const lines = await sql.getIndexer().findExactIndexLines(source, field, value);
    return lines.flatMap((line) => Object.keys(line.ref)).sort();
  }
  return { repository, sql, write, matches };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it("updates visibility of unlisted array records in both directions across sources", async () => {
  const { sql, write, matches } = setup({ sources: {
    posts: jsonSource("posts"), notes: jsonSource("notes"),
  } });
  await write("posts/a.json", { name: "object post" });
  await write("posts/b.json", [{ slug: "shared", name: "post" }]);
  await write("notes/a.json", [{ slug: "shared", name: "note" }]);
  await write("notes/b.json", [{ slug: "keeper", name: "also hidden" }]);
  await sql.saveIndexes();
  expect(await matches("posts", "slug", "shared")).toEqual([]);
  expect(await matches("notes", "name", "note")).toEqual(["shared"]);

  await write("posts/a.json", [{ slug: "new-post", name: "new post" }]);
  await write("notes/0.json", { name: "object note" });
  await write("notes/a.json", [{ slug: "hidden", name: "hidden note" }]);
  await sql.getIndexer().updateIndexesForFiles([
    { source: "posts", slug: "a", status: "D", fields: { name: "object post" } },
    { source: "notes", slug: "0", status: "A" },
    { source: "posts", slug: "new-post", status: "A" },
    { source: "notes", slug: "hidden", status: "A", fields: { name: "hidden note" } },
  ]);

  expect(await matches("posts", "name", "post")).toEqual(["shared"]);
  expect(await matches("posts", "name", "new post")).toEqual(["new-post"]);
  expect(await matches("posts", "slug", "a")).toEqual([]);
  expect(await matches("notes", "name", "object note")).toEqual(["0"]);
  expect(await matches("notes", "slug", "shared")).toEqual([]);
  expect(await matches("notes", "slug", "keeper")).toEqual([]);
  expect(await matches("notes", "slug", "hidden")).toEqual([]);
});

it.each([false, true])("reindexes an array slug still present after deletion (explicit addition: %s)", async (explicitAdd) => {
  const { sql, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), customIndex: { label: {} } },
  } });
  await write("posts/a.json", [{ slug: "shared", name: "old" }]);
  await write("posts/b.json", []);
  await sql.saveIndexes();
  await write("posts/a.json", [{ slug: "trigger", name: "new" }]);
  await write("posts/b.json", [{ slug: "shared", name: "replacement" }]);
  const entries: DiffEntry[] = [
    { source: "posts", slug: "trigger", status: "A" },
    { source: "posts", slug: "shared", status: "D", fields: { name: "old" } },
  ];
  if (explicitAdd) entries.splice(1, 0, {
    source: "posts", slug: "shared", status: "A", fields: { name: "replacement", label: "from addition" },
  });
  await sql.getIndexer().updateIndexesForFiles(entries);

  expect(await matches("posts", "name", "old")).toEqual([]);
  expect(await matches("posts", "name", "replacement")).toEqual(["shared"]);
  expect(await matches("posts", "name", "new")).toEqual(["trigger"]);
  expect(await matches("posts", "label", "from addition")).toEqual(explicitAdd ? ["shared"] : []);
});

it.each(["fields", "oldFields"] as const)("preserves prior computed values when only %s is supplied", async (side) => {
  const { sql, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), customIndex: { labels: {} } },
  } });
  await write("posts/a.json", { name: "old" });
  await sql.saveIndexes({ "posts.labels": () => ["kept", [42, null, [false]], undefined] });
  expect(await matches("posts", "labels", "42")).toEqual(["a"]);
  expect(await matches("posts", "labels", "false")).toEqual(["a"]);
  expect(await matches("posts", "labels", "null")).toEqual([]);

  await write("posts/a.json", { name: "new" });
  await sql.getIndexer().updateIndexesForFiles([{
    source: "posts", slug: "a", status: "M",
    [side]: { labels: ["fresh", [7, null, [true]], undefined] },
  }]);

  expect(await matches("posts", "name", "old")).toEqual([]);
  expect(await matches("posts", "name", "new")).toEqual(["a"]);
  expect(await matches("posts", "labels", "kept")).toEqual(["a"]);
  expect(await matches("posts", "labels", "fresh")).toEqual(side === "fields" ? ["a"] : []);
  expect(await matches("posts", "labels", "7")).toEqual(side === "fields" ? ["a"] : []);
  expect(await matches("posts", "labels", "true")).toEqual(side === "fields" ? ["a"] : []);
  expect(await matches("posts", "labels", "null")).toEqual([]);
});

it("keeps other indexes usable when a custom callback throws during save and update", async () => {
  const { sql, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), customIndex: { risky: {}, safe: {} } },
  } });
  const custom = {
    "posts.risky": (record: { risky?: string }) => {
      if (record.risky) return record.risky;
      throw new Error("missing input");
    },
    "posts.safe": (record: { name: string }) => `safe-${record.name}`,
  };
  await write("posts/a.json", { name: "first" });
  await write("posts/b.json", { name: "second", risky: "previous" });
  await sql.saveIndexes(custom);
  expect(await matches("posts", "safe", "safe-first")).toEqual(["a"]);
  expect(await matches("posts", "risky", "previous")).toEqual(["b"]);

  await write("posts/b.json", { name: "updated" });
  await sql.getIndexer(custom).updateIndexesForFiles([{ source: "posts", slug: "b", status: "M" }]);
  expect(await matches("posts", "risky", "previous")).toEqual([]);
  expect(await matches("posts", "safe", "safe-second")).toEqual([]);
  expect(await matches("posts", "safe", "safe-updated")).toEqual(["b"]);
  expect(await matches("posts", "name", "updated")).toEqual(["b"]);
});

it("updates Markdown with a stale listing and JSON when listing fails", async () => {
  const { sql, repository, write, matches } = setup({ sources: {
    posts: { type: "markdown", pattern: "posts/*.md", schema: {}, index: { name: {} } },
    notes: jsonSource("notes"),
  } });
  const listFiles = repository.listFiles.bind(repository);
  vi.spyOn(repository, "listFiles").mockImplementation(async (pattern) => {
    if (pattern === "posts/*.md") return ["posts/deleted.md"];
    if (pattern === "notes/*.json") throw new Error("listing unavailable");
    return listFiles(pattern);
  });
  // An inconclusive negative from the storage adapter still permits a direct read.
  const exists = repository.exists.bind(repository);
  vi.spyOn(repository, "exists").mockImplementation(async (file) =>
    file === "notes/a.json" || file === "posts/a.md" ? false : exists(file)
  );
  await repository.writeFile("posts/a.md", "---\nname: markdown\n---\n");
  await write("notes/a.json", { name: "json" });
  await sql.getIndexer().updateIndexesForFiles([
    { source: "posts", slug: "a", status: "A" },
    { source: "notes", slug: "a", status: "A" },
  ]);
  expect(await matches("posts", "name", "markdown")).toEqual(["a"]);
  expect(await matches("notes", "name", "json")).toEqual(["a"]);
});

it("loads a numeric slug without selecting another array element and creates the default slug index", async () => {
  const { sql, write } = setup({ sources: {
    notes: { type: "json", pattern: "notes.json", schema: {} },
  } });
  await write("notes.json", [{ slug: 7, name: "seven" }, { slug: 42, name: "answer" }]);
  await sql.saveIndexes();
  const { data } = await sql.from<SourceRecord, "slug">("notes").where("slug", "eq", "42").exec();
  expect(data.map(({ slug, name }) => ({ slug, name }))).toEqual([{ slug: "42", name: "answer" }]);
});

it("updates slug-keyed relations and ignores null keys, missing targets and missing target values", async () => {
  const { sql, write, matches } = setup({ sources: {
    posts: {
      ...jsonSource("posts"),
      index: { "tags.name": {}, "same.name": {} },
      relations: {
        tags: { type: "hasMany", to: "tags", localKey: "tags", foreignKey: "slug" },
        same: { type: "hasOne", to: "tags", localKey: "slug", foreignKey: "slug" },
      },
    },
    tags: jsonSource("tags"),
  } });
  await write("posts/a.json", { tags: [null, "b", "missing", "c"] });
  await write("posts/unmatched.json", { tags: [null, "missing"] });
  await write("tags/a.json", { name: "old" });
  await write("tags/b.json", { name: "blue" });
  await write("tags/c.json", {});
  await write("tags/null.json", { name: "literal null" });
  await sql.saveIndexes();
  expect(await matches("posts", "tags", "b")).toEqual(["a"]);
  expect(await matches("posts", "tags.name", "blue")).toEqual(["a"]);
  expect(await matches("posts", "tags.name", "literal null")).toEqual([]);
  expect(await matches("posts", "tags.name", "undefined")).toEqual([]);
  expect(await matches("posts", "same.name", "old")).toEqual(["a"]);

  await write("tags/a.json", { name: "new" });
  await write("tags/missing.json", { name: "found" });
  await sql.getIndexer().updateIndexesForFiles([
    { source: "tags", slug: "a", status: "M" },
    { source: "tags", slug: "missing", status: "A" },
  ]);
  expect(await matches("posts", "same.name", "old")).toEqual([]);
  expect(await matches("posts", "same.name", "new")).toEqual(["a"]);
  expect(await matches("posts", "tags.name", "found")).toEqual(["a", "unmatched"]);
});

it("removes nested custom values using the deletion payload when the slug index is missing", async () => {
  const { sql, repository, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), customIndex: { "meta.labels": {} } },
  } });
  await write("posts/a.json", { name: "deleted" });
  await write("posts/b.json", { name: "kept" });
  await sql.saveIndexes({ "posts.meta.labels": () => ["shared", [42, null, [false]]] });
  expect(await matches("posts", "meta.labels", "42")).toEqual(["a", "b"]);

  await repository.removeDir("index/posts.slug");
  await repository.removeFile("posts/a.json");
  await sql.getIndexer().updateIndexesForFiles([{
    source: "posts", slug: "a", status: "D",
    fields: { name: "deleted", "meta.labels": ["shared", [42, null, [false]]] },
  }]);
  for (const value of ["shared", "42", "false"]) {
    expect(await matches("posts", "meta.labels", value)).toEqual(["b"]);
  }
  expect(await matches("posts", "meta.labels", "null")).toEqual([]);
});

it("indexes nested records with null array entries and null field values", async () => {
  const { sql, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), index: { "meta.labels": {} } },
  } });
  await write("posts/a.json", { meta: [[null, { labels: ["one", [null, 42]] }, { labels: null }]] });
  await sql.saveIndexes();
  expect(await matches("posts", "meta.labels", "one")).toEqual(["a"]);
  expect(await matches("posts", "meta.labels", "42")).toEqual(["a"]);
  expect(await matches("posts", "meta.labels", "null")).toEqual([]);
  expect(await matches("posts", "meta.labels", "undefined")).toEqual([]);
});

it("indexes a raw custom field on addition when the diff has no fields and no callback", async () => {
  const { sql, write, matches } = setup({ sources: {
    posts: { ...jsonSource("posts"), customIndex: { label: {} } },
  } });
  await write("posts/a.json", { name: "new", label: "raw label" });
  await sql.getIndexer().updateIndexesForFiles([{ source: "posts", slug: "a", status: "A" }]);
  expect(await matches("posts", "label", "raw label")).toEqual(["a"]);
});
