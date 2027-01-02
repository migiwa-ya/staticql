import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineStaticQL, StaticQLConfig } from "../src/index.js";
import { StaticQL } from "../src/StaticQL.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { DiffEntry, SourceRecord } from "../src/types.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function writeRecord(root: string, source: string, record: Record<string, unknown>) {
  const fields = Object.entries(record).map(([key, value]) =>
    `${key}: ${Array.isArray(value) ? JSON.stringify(value) : value}`
  );
  fs.writeFileSync(path.join(root, source, `${record.slug}.md`), `---\n${fields.join("\n")}\n---\n`);
}

async function createFixture(config: StaticQLConfig, records: Record<string, Record<string, unknown>[]>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-incremental-modify-"));
  roots.push(root);
  for (const source of Object.keys(config.sources)) fs.mkdirSync(path.join(root, source));
  for (const [source, sourceRecords] of Object.entries(records)) {
    for (const record of sourceRecords) writeRecord(root, source, record);
  }
  const staticql = defineStaticQL(config)({ repository: new FsRepository(root) });
  await staticql.saveIndexes();
  return { root, staticql };
}

async function slugs(staticql: StaticQL, field: string, value: string) {
  return (await staticql.from<SourceRecord, string>("s").where(field, "eq", value).exec())
    .data.map((record) => record.slug).sort();
}

const config: StaticQLConfig = {
  sources: {
    s: {
      type: "markdown",
      pattern: "s/*.md",
      schema: { type: "object" },
      index: { name: { indexDepth: 3 }, "bySlug.name": {} },
      relations: {
        bySlug: { type: "hasMany", to: "t", localKey: "target", foreignKey: "slug" },
      },
    },
    t: {
      type: "markdown",
      pattern: "t/*.md",
      schema: { type: "object" },
      index: { name: {} },
    },
  },
};

describe("incremental modify entries (#68)", () => {
  it("replaces old values, preserves shared relation refs, and creates new deep prefixes", async () => {
    const fixture = await createFixture(config, {
      s: [
        { slug: "one", name: "old", target: ["a"] },
        { slug: "two", name: "second", target: ["a"] },
      ],
      t: [
        { slug: "a", name: "oak" },
        { slug: "z", name: "zebra" },
      ],
    });

    writeRecord(fixture.root, "s", { slug: "one", name: "quartz", target: ["z"] });
    const modified: DiffEntry = {
      status: "M",
      source: "s",
      slug: "one",
      oldFields: { slug: "one", name: ["old"], target: ["a"] },
      fields: { slug: "one", name: ["quartz"], target: ["z"] },
    };
    await fixture.staticql.getIndexer().updateIndexesForFiles([modified]);

    expect(await slugs(fixture.staticql, "name", "quartz")).toEqual(["one"]);
    expect(await slugs(fixture.staticql, "name", "old")).toEqual([]);
    expect(await slugs(fixture.staticql, "bySlug.name", "oak")).toEqual(["two"]);
    expect(await slugs(fixture.staticql, "bySlug.name", "zebra")).toEqual(["one"]);

    writeRecord(fixture.root, "s", { slug: "added", name: "xylophone", target: ["a"] });
    await fixture.staticql.getIndexer().updateIndexesForFiles([
      { status: "A", source: "s", slug: "added", fields: { name: ["xylophone"] } },
    ]);
    expect(await slugs(fixture.staticql, "name", "xylophone")).toEqual(["added"]);

    writeRecord(fixture.root, "s", { slug: "external", name: "newapi", target: ["a"] });
    await fixture.staticql.getIndexer().updateIndexesForFiles([
      { status: "M", source: "s", slug: "external", fields: { name: ["newapi"] } },
    ]);
    expect(await slugs(fixture.staticql, "name", "newapi")).toEqual(["external"]);
  });
});

const queryFirstConfig: StaticQLConfig = {
  sources: {
    p: {
      type: "markdown", pattern: "p/*.md", schema: {}, index: { "group.name": {} },
      relations: { group: { type: "hasOne", to: "g", localKey: "gid", foreignKey: "slug" } },
    },
    g: { type: "markdown", pattern: "g/*.md", schema: {}, index: { name: {} } },
  },
};

it("rebuilds all source indexes after querying g first", async () => {
  const { root } = await createFixture(queryFirstConfig, {
    p: [{ slug: "post", gid: "group" }],
    g: [{ slug: "group", name: "old" }],
  });
  const staticql = defineStaticQL(queryFirstConfig)({ repository: new FsRepository(root) });
  expect((await staticql.from("g").exec()).data).toHaveLength(1);
  fs.rmSync(path.join(root, "index"), { recursive: true });
  await staticql.saveIndexes();

  const rebuilt = defineStaticQL(queryFirstConfig)({ repository: new FsRepository(root) });
  expect((await rebuilt.from("p").exec()).data.map((record) => record.slug)).toEqual(["post"]);
});

it("updates other sources' relation indexes after querying g first", async () => {
  const { root } = await createFixture(queryFirstConfig, {
    p: [{ slug: "post", gid: "group" }],
    g: [{ slug: "group", name: "old" }],
  });
  const staticql = defineStaticQL(queryFirstConfig)({ repository: new FsRepository(root) });
  expect((await staticql.from("g").exec()).data).toHaveLength(1);
  writeRecord(root, "g", { slug: "group", name: "new" });
  await staticql.getIndexer().updateIndexesForFiles([
    { status: "M", source: "g", slug: "group", fields: { name: ["new"] }, oldFields: { name: ["old"] } },
  ]);

  const updated = defineStaticQL(queryFirstConfig)({ repository: new FsRepository(root) });
  const query = (value: string) => updated.from<SourceRecord, string>("p")
    .where("group.name", "eq", value).exec();
  expect((await query("new")).data.map((record) => record.slug)).toEqual(["post"]);
  expect((await query("old")).data).toEqual([]);
});

it.each(["A", "M"] as const)("matches a full rebuild for an empty Markdown file (%s)", async (status) => {
  const config: StaticQLConfig = { sources: {
    p: { type: "markdown", pattern: "p/*.md", schema: {}, index: { title: {} } },
  } };
  const { root, staticql } = await createFixture(config, {
    p: [
      { slug: "keep", title: "Keep" },
      ...(status === "M" ? [{ slug: "empty", title: "Before" }] : []),
    ],
  });
  const file = "p/empty.md";
  const before = status === "M" ? fs.readFileSync(path.join(root, file), "utf-8") : null;
  fs.writeFileSync(path.join(root, file), "");
  const entries = await extractDiff({
    baseRef: "base", headRef: "head", baseDir: root, config,
    diffProvider: {
      async diffLines() { return [{ status, path: file }]; },
      async gitShow(ref) {
        if (ref === "head") return "";
        if (before === null) throw new Error("The added file has no base revision");
        return before;
      },
    },
  });
  expect(entries.map(({ status, slug }) => ({ status, slug }))).toEqual([{ status, slug: "empty" }]);
  await staticql.getIndexer().updateIndexesForFiles(entries);

  const indexRoot = path.join(root, "index");
  const snapshot = () => fs.readdirSync(indexRoot, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl")).sort()
    .map((file) => [file, fs.readFileSync(path.join(indexRoot, file), "utf-8").trim().split("\n").sort()]);
  const incremental = snapshot();
  fs.rmSync(indexRoot, { recursive: true });
  await defineStaticQL(config)({ repository: new FsRepository(root) }).saveIndexes();
  expect(incremental).toEqual(snapshot());
});
