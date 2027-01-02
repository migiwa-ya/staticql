import { expect, it, vi } from "vitest";
import { defineStaticQL, type DiffEntry, type StaticQLConfig } from "../src/index.js";
import type { SourceRecord, Relation } from "../src/types.js";
import { fileDiff, indexFiles, indexRows, inWorkspace, seeded, source, writeJson } from "./property-fixture.js";

it.each([["json", 817], ["yaml", 818]] as const)(
  "ignores later wildcard arrays in %s builds and updates (seed %i)", async (type, seed) => inWorkspace(async (repo) => {
    const pick = seeded(seed);
    const config = { sources: { p: { ...source(`p/*.${type}`, { name: {} }), type } } };
    const article = `p/a.${type}`;
    const group = `p/z.${type}`;
    const current = repo("current");
    const full = repo("full");
    const single = { name: pick(["Amy", "あ", "😀"]) };
    const array = [{ slug: "b", name: "hidden" }];
    const encode = (value: typeof single | typeof array) => type === "json" ? JSON.stringify(value) :
      Array.isArray(value) ? value.map(({ slug, name }) => `- slug: ${slug}\n  name: ${name}\n`).join("") : `name: ${value.name}\n`;
    const warn = vi.fn();
    const open = (repository: typeof current) => defineStaticQL(config)({ repository,
      options: { logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } },
    });
    const sql = open(current);
    await current.writeFile(article, encode(single));
    await current.writeFile(group, encode(array));
    await sql.saveIndexes();
    const initial = await indexFiles(current);
    expect.soft(warn, "one warning when arrays are skipped").toHaveBeenCalledTimes(1);
    await full.writeFile(article, encode(single));
    await open(full).saveIndexes();
    expect.soft(initial, "initial build with a later array").toEqual(await indexFiles(full));
    const result = await sql.from<SourceRecord>("p").exec().catch((error: Error) => error.message);
    expect.soft(result, "read articles after initial build").toMatchObject({ data: [{ ...single, slug: "a" }] });

    const next = [{ slug: "c", name: "also hidden" }];
    await current.writeFile(group, encode(next));
    await sql.getIndexer().updateIndexesForFiles(await fileDiff(config, group, array, next, { encode }));
    expect(await indexFiles(current), "replace a skipped array through extractDiff").toEqual(await indexFiles(full));

    await current.removeFile(article);
    await current.removeDir("index");
    await sql.saveIndexes();
    expect(await indexRows(current, "p.slug")).toEqual(['["c","c","c"]']);
    expect(await indexRows(current, "p.name")).toEqual(['["also hidden","c","c"]']);

    await current.writeFile(article, encode(single));
    await current.removeDir("index");
    await sql.saveIndexes();
    expect(await indexFiles(current), "rebuild with the first object restored").toEqual(initial);
  })
);

it.each([[901, "herb", 1], [902, "薬草", 2], [903, "🌿", 3]] as const)(
  "retains custom rows on sparse callback-free updates (case %i)", async (caseId, alias, indexDepth) => inWorkspace(async (repo) => {
    const config = { sources: { p: { ...source("p/*.json"), customIndex: { tags: { indexDepth } } } } };
    const before = { category: alias };
    const after = { ...before, tags: ["mint"] };
    const current = repo("current");
    const warn = vi.fn();
    const sql = defineStaticQL(config)({ repository: current, options: { logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } } });
    const callbacks = { "p.tags": (row: SourceRecord) => row.category };
    await writeJson(current, { "p/a.json": before, "p/b.json": before });
    await sql.saveIndexes(callbacks);
    await writeJson(current, { "p/a.json": after, "p/b.json": after });
    const diff: DiffEntry[] = (await Promise.all(["p/a.json", "p/b.json"].map((path) =>
      fileDiff(config, path, before, after)
    ))).flat().map((entry) => {
      if (caseId === 901) return { ...entry, fields: undefined };
      if (caseId === 902) return { ...entry, oldFields: undefined };
      return { ...entry, status: "A" };
    });
    await sql.getIndexer().updateIndexesForFiles(JSON.parse(JSON.stringify(diff)));
    const full = repo("full");
    await writeJson(full, { "p/a.json": after, "p/b.json": after });
    await defineStaticQL(config)({ repository: full }).saveIndexes(callbacks);
    expect(await indexFiles(current), JSON.stringify(diff)).toEqual(await indexFiles(full));
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('custom index "p.tags": no callback'));
  })
);

it("matches a full build after computed values cross JSON (seed 781)", async () => inWorkspace(async (repo) => {
  const pick = seeded(781);
  const config: StaticQLConfig = { sources: { p: {
    ...source("p/*.json"), customIndex: { tags: { indexDepth: 2 } },
  } } };
  const callbacks = { "p.tags": (row: SourceRecord) => row.aliases };
  const path = "p/a.json";
  const before = { tags: ["base"], aliases: ["old"] };
  const after = { tags: ["base", "new"], aliases: [pick(["あ", "emoji😀", ""])] };
  const current = repo("current");
  const open = (repository: typeof current) => defineStaticQL(config)({ repository });
  await writeJson(current, { [path]: before });
  await open(current).saveIndexes(callbacks);
  await writeJson(current, { [path]: after });
  const changes = await fileDiff(config, path, before, after, { customIndexers: callbacks });
  await open(current).getIndexer().updateIndexesForFiles(JSON.parse(JSON.stringify(changes)));

  const full = repo("full");
  await writeJson(full, { [path]: after });
  await open(full).saveIndexes(callbacks);
  expect(await indexFiles(current), JSON.stringify(changes)).toEqual(await indexFiles(full));
}));

const relations: Relation[] = [
  { type: "belongsTo", to: "target", localKey: "g", foreignKey: "slug" },
  { type: "belongsToMany", to: "target", localKey: "g", foreignKey: "slug" },
  { type: "hasOne", to: "target", localKey: "g", foreignKey: "slug" },
  { type: "hasMany", to: "target", localKey: "g", foreignKey: "owner" },
  { type: "hasOneThrough", to: "target", through: "links", sourceLocalKey: "g",
    throughForeignKey: "owner", throughLocalKey: "target", targetForeignKey: "slug" },
  { type: "hasManyThrough", to: "target", through: "links", sourceLocalKey: "g",
    throughForeignKey: "owner", throughLocalKey: "target", targetForeignKey: "slug" },
];

it.each(relations.map((relation, i) => ({ relation, type: relation.type, seed: 502 + i })))(
  "matches a full rebuild for $type with overlapping sources (seed $seed)", async ({ relation, seed }) => inWorkspace(async (repo) => {
    const pick = seeded(seed);
    const depth = ([1, 2, 3] as const)[seed % 3];
    const config: StaticQLConfig = { sources: {
      docs: { ...source("docs/*.json", { "g.name": { indexDepth: depth } }), relations: { g: relation },
        customIndex: { title: { indexDepth: depth } } },
      blog: source("docs/blog/*.json", { title: { indexDepth: depth } }),
      target: source("target/*.json", { name: {}, owner: {} }),
      links: source("links/*.json"),
    } };
    const callbacks = { "docs.title": (r: SourceRecord) =>
      [r.g].flat().filter(Boolean).map((target) => target.name) };
    const files: Record<string, { g?: string; title?: string; name?: string; owner?: string; target?: string }> = {
      "docs/a.json": { g: "one", title: pick(["a", "ab", ""]) },
      "docs/blog/b.json": { g: "one", title: pick(["b", "あ", "😀"]) },
      "docs/blog/keep.json": { g: "one", title: "keep" },
      "links/a.json": { owner: "one", target: "one" },
      "target/one.json": { name: "", owner: "one" },
    };
    const current = repo("current");
    const sql = defineStaticQL(config)({ repository: current });
    await writeJson(current, files);
    await sql.saveIndexes(callbacks);
    const indexer = sql.getIndexer(callbacks);
    const changes = [
      ["target/one.json", { name: pick(["new", "日本", "🎉"]), owner: "one" }],
      ["docs/blog/b.json", { g: "one", title: "" }],
      ["target/one.json", { name: "", owner: "one" }],
      ["docs/blog/b.json", undefined],
    ] as const;
    for (const [step, [path, after]] of changes.entries()) {
      const diff = await fileDiff(config, path, files[path], after);
      if (after === undefined) {
        delete files[path];
        await current.removeFile(path);
      } else {
        files[path] = after;
        await writeJson(current, { [path]: after });
      }
      await indexer.updateIndexesForFiles(diff.map((entry) =>
        entry.status === "D" ? entry : { ...entry, status: step === 1 ? "A" : "M", fields: undefined, oldFields: undefined }
      ));
      const inputs = Object.entries(files);
      const docs = inputs.filter(([path]) => path.startsWith("docs/"));
      const targets = inputs.filter(([path]) => path.startsWith("target/"));
      const links = inputs.filter(([path]) => path.startsWith("links/"));
      const slug = (path: string) => path.slice(path.indexOf("/") + 1, -5).replaceAll("/", "--");
      const joined = docs.flatMap(([docPath, doc]) => {
        const matches = targets.filter(([targetPath, target]) => {
          if (relation.type === "hasMany") return target.owner === doc.g;
          if (relation.type === "hasOneThrough" || relation.type === "hasManyThrough") {
            return links.some(([, link]) => link.owner === doc.g && link.target === slug(targetPath));
          }
          return slug(targetPath) === doc.g;
        });
        return matches.map(([targetPath, target]) => ({ doc: slug(docPath), target: slug(targetPath), name: target.name }));
      });
      expect(await indexRows(current, "docs.g.name"), `step ${step + 1}`).toEqual(
        joined.map(({ doc, target, name }) => JSON.stringify([name, target, doc])).sort()
      );
      const titles = [...docs.map(([path, row]) => ({ doc: slug(path), name: row.title })), ...joined];
      expect(await indexRows(current, "docs.title"), `step ${step + 1}`).toEqual(
        [...new Set(titles.map(({ doc, name }) => JSON.stringify([name, doc, doc])))].sort()
      );
      const full = repo(`full-${step}`);
      await writeJson(full, files);
      await defineStaticQL(config)({ repository: full }).saveIndexes(callbacks);
      expect(await indexFiles(current), `step ${step + 1}: ${JSON.stringify(diff)}`).toEqual(await indexFiles(full));
    }
  })
);

it.each([1, 2, 3] as const)("keeps empty prefix dictionaries in sync at depth %i (seed 1601)", async (indexDepth) => inWorkspace(async (repo) => {
  const pick = seeded(1601);
  const config = { sources: { p: source("p/*.json", { title: { indexDepth } }) } };
  const current = repo("current");
  const sql = defineStaticQL(config)({ repository: current });
  const indexer = sql.getIndexer();
  const path = "p/a.json";
  let before: { title: string } | undefined;
  for (const [step, title] of ["", pick(["abc", "あ", "😀"]), "", undefined].entries()) {
    const after = title === undefined ? undefined : { title };
    if (after) await writeJson(current, { [path]: after });
    else await current.removeFile(path);
    await indexer.updateIndexesForFiles(await fileDiff(config, path, before, after));
    const full = repo(`full-${step}`);
    if (after) {
      await writeJson(full, { [path]: after });
      await defineStaticQL(config)({ repository: full }).saveIndexes();
    }
    const expected = await indexFiles(full);
    if (title === "") {
      expect.soft(expected["index/p.title/_prefixes.jsonl"], `step ${step + 1}: full dictionary`).toBe("");
      expect.soft((await indexFiles(current))["index/p.title/_prefixes.jsonl"], `step ${step + 1}: updated dictionary`).toBe("");
    }
    expect(await indexFiles(current), `step ${step + 1}: title ${JSON.stringify(title)}`).toEqual(expected);
    before = after;
  }
}));

it.each(["array", "single"] as const)(
  "Y9 matches a full build after extractDiff changes an array with %s first",
  async (first) => inWorkspace(async (repo) => {
    const config = { sources: { p: source("p/*.json", { name: {} }) } };
    const current = repo("current");
    const full = repo("full");
    const sql = defineStaticQL(config)({ repository: current });
    const file = first === "array" ? "p/a.json" : "p/z.json";
    const other = first === "array" ? "p/z.json" : "p/a.json";
    const before = [{ slug: "changed", name: "old" }, { slug: "removed", name: "gone" }];
    const after = [{ slug: "changed", name: "new" }, { slug: "added", name: "fresh" }];
    const single = { name: "keep" };

    await writeJson(current, { [file]: before, [other]: single });
    await sql.saveIndexes();
    await writeJson(current, { [file]: after });
    const diff = await fileDiff(config, file, before, after);
    expect(diff).toHaveLength(3);
    const list = vi.spyOn(current, "listFiles");
    await sql.getIndexer().updateIndexesForFiles(diff);
    expect(list.mock.calls.filter(([pattern]) => pattern === "p/*.json")).toEqual([["p/*.json"]]);

    await writeJson(full, { [file]: after, [other]: single });
    await defineStaticQL(config)({ repository: full }).saveIndexes();
    expect(await indexFiles(current)).toEqual(await indexFiles(full));
  })
);
