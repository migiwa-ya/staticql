import { expect, it } from "vitest";
import { defineStaticQL, type DiffEntry, type StaticQLConfig } from "../src/index.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import type { Relation, SourceRecord } from "../src/types.js";
import { indexRows, inWorkspace, seeded, source, writeJson } from "./property-fixture.js";

const slugs = ["a", "b", "c"] as const;
const types = ["belongsTo", "belongsToMany", "hasOne", "hasMany", "hasOneThrough", "hasManyThrough"] as const;
const modes = ["index", "custom", "callback"] as const;
const fields = ["g.name", "g.length"] as const;
const names = ["red", "blue", "green"] as const;
const lengths = [7, 8, 9] as const;
const runs = Number(process.env.PROPERTY_RUNS ?? 18);
const seed = Number(process.env.PROPERTY_SEED ?? 380151);

type Keys = string | readonly string[];
type Article = { slug: string; parent: Keys; note: number };
type Target = { slug: string; code: Keys; meta: { code: Keys }; name: string; length: number; title?: string };
type Link = { slug: string; owner: Keys; dest: Keys; title?: string };
type Input = {
  p: readonly Article[];
  t: readonly Target[];
  m: readonly Link[];
  moved?: string;
};
type Scenario = {
  type: typeof types[number];
  mode: typeof modes[number];
  foreignKey: "slug" | "code" | "meta.code";
  localKey: "g" | "parent";
  arrayLinks?: boolean;
  fixedLinks?: boolean;
};
type Row = [field: typeof fields[number], value: string, vs: string, article: string];

const articleTitle = ({ note, slug }: Article) => `${note}-${slug}`;
const keys = (key: Keys) => typeof key === "string" ? [key] : key;

function expectedTargets(input: Input, { type, foreignKey }: Scenario, article: Article): Target[] {
  const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug < b.slug ? -1 : Number(a.slug > b.slug);
  const links = [...input.m].sort(bySlug);
  const targets = [...input.t].sort(bySlug);
  const lookup = (key: string) => targets.filter((target) =>
    keys(foreignKey === "meta.code" ? target.meta.code : target[foreignKey]).includes(key));
  const related = keys(article.parent).flatMap((key) => type.endsWith("Through")
    ? links.filter(({ owner }) => keys(owner).includes(key)).flatMap(({ dest }) => keys(dest).flatMap(lookup))
    : lookup(key));
  return type.startsWith("hasOne") ? related.slice(0, 1) : [...new Set(related)];
}

function expectedRows(input: Input, scenario: Scenario): string[] {
  const rows: Row[] = [];
  for (const article of input.p) {
    const selected = expectedTargets(input, scenario, article);
    for (const target of selected) {
      rows.push(["g.name", target.name, target.slug, article.slug]);
      rows.push(["g.length", String(target.length), target.slug, article.slug]);
    }
    if (scenario.mode === "callback") {
      rows.push(["g.name", `computed-${article.note}-${selected.map(({ name }) => name).join("-")}`, article.slug, article.slug]);
    }
  }
  return [...new Set(rows.map((row) => JSON.stringify(row)))].sort();
}

function files(input: Input, { type, localKey, arrayLinks, fixedLinks }: Scenario) {
  const result: Record<string, unknown> = {};
  for (const article of input.p) {
    const { slug, parent, note } = article;
    result[`p/${slug}.json`] = { [localKey]: parent, note, title: articleTitle(article) };
  }
  for (const { slug, ...target } of input.t) result[`t/${slug}.json`] = target;
  if (type.endsWith("Through")) {
    if (fixedLinks) {
      result["m.json"] = input.m;
    } else if (arrayLinks) {
      const ordered = [...input.m].sort((a, b) => a.slug.localeCompare(b.slug));
      result["m/left.json"] = ordered.filter(({ slug }) => slug !== input.moved);
      result["m/right.json"] = ordered.filter(({ slug }) => slug === input.moved);
    } else {
      for (const { slug, ...link } of input.m) result[`m/${slug}.json`] = link;
    }
  }
  return result;
}

function check(scenario: Scenario, inputs: readonly Input[], label: string) {
  return inWorkspace(async (repo) => {
    const { type, mode, foreignKey, localKey } = scenario;
    const relation: Relation = type === "hasOneThrough" || type === "hasManyThrough"
      ? { type, through: "m", to: "t", sourceLocalKey: localKey,
        throughForeignKey: "owner", throughLocalKey: "dest", targetForeignKey: foreignKey }
      : { type, to: "t", localKey, foreignKey };
    const indexes = { "g.name": {}, "g.length": {} };
    const titleIndex = { title: {} };
    const config: StaticQLConfig = { sources: {
      p: { ...source("p/*.json", mode === "index" ? { ...titleIndex, ...indexes } : titleIndex), relations: { g: relation },
        ...(mode === "index" ? {} : { customIndex: indexes }) },
      t: source("t/*.json", titleIndex),
      ...("through" in relation ? { m: source(scenario.fixedLinks ? "m.json" : "m/*.json", titleIndex) } : {}),
    } };
    const customIndexers = mode === "callback" ? {
      "p.g.name": (row: SourceRecord) => {
        const related = (Array.isArray(row.g) ? row.g : [row.g]).filter(
          (value): value is Target => value != null && typeof value === "object",
        );
        return `computed-${row.note}-${related.map(({ name }) => name).join("-")}`;
      },
    } : undefined;

    const current = repo("current");
    const full = repo("full");
    const open = (repository: typeof current) => defineStaticQL(config)({ repository });
    const sql = open(current);
    let before: Record<string, unknown> = {};
    let previousRows: string[] = [];

    for (const [step, input] of inputs.entries()) {
      const after = files(input, scenario);
      const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((path) => JSON.stringify(before[path]) !== JSON.stringify(after[path]));
      const context = JSON.stringify({ label, scenario, step, before, after });
      try {
        const edits = Object.fromEntries(paths.filter((path) => path in after).map((path) => [path, after[path]]));
        const deleted = paths.filter((path) => !(path in after));
        await Promise.all([current, full].flatMap((repository) => [
          writeJson(repository, edits),
          ...deleted.map((path) => repository.removeFile(path)),
        ]));
        const rebuilt = open(full);
        const rebuild = async () => {
          if (step > 0) await full.removeDir("index");
          await rebuilt.saveIndexes(customIndexers);
        };
        const update = async () => {
          if (step === 0) return sql.saveIndexes(customIndexers);
          const diff = await extractDiff({
            config, customIndexers, baseDir: ".", baseRef: "before", headRef: "after",
            diffProvider: {
              diffLines: async () => paths.map((path): { path: string; status: DiffEntry["status"] } =>
                ({ path, status: !(path in before) ? "A" : !(path in after) ? "D" : "M" })),
              gitShow: async (ref, path) => JSON.stringify((ref === "before" ? before : after)[path]),
            },
          });
          await sql.getIndexer(customIndexers).updateIndexesForFiles(JSON.parse(JSON.stringify(diff)));
        };
        await Promise.all([rebuild(), update()]);

        // A slug join requires each referenced record to exist. Wildcard array
        // elements also lack a path that loadBySlug can derive from their slug.
        const targetSlugs = new Set(input.t.map(({ slug }) => slug));
        const joinKeys = type.endsWith("Through") ? input.m.flatMap(({ dest }) => keys(dest))
          : input.p.flatMap(({ parent }) => keys(parent));
        const canJoin = !scenario.arrayLinks && (foreignKey !== "slug" || joinKeys.every((key) => targetSlugs.has(key)));
        const expected = expectedRows(input, scenario);
        const expectedEntries = expected.map((row) => JSON.parse(row) as Row);
        const oldAndNew = [...previousRows.map((row) => JSON.parse(row) as Row), ...expectedEntries];
        for (const [kind, repository, query] of [["full", full, rebuilt], ["incremental", current, sql]] as const) {
          if (canJoin) {
            const direction = step % 2 === 0 ? "asc" : "desc";
            const wanted = [...input.p].sort((a, b) => articleTitle(a).localeCompare(articleTitle(b)));
            if (direction === "desc") wanted.reverse();
            const { data } = await query.from<SourceRecord, "title">("p").join("g").orderBy("title", direction).exec();
            const relatedSlugs = (target: Target | Target[] | null) =>
              [...new Set((Array.isArray(target) ? target : target ? [target] : []).map(({ slug }) => slug))].sort();
            expect(data.map(({ slug, g }) => [slug, relatedSlugs(g)]), `${kind} title join ${direction}`)
              .toEqual(wanted.map((article) => [article.slug, relatedSlugs(expectedTargets(input, scenario, article))]));
          }
          await Promise.all(fields.map(async (field) => {
            const expectedField = expectedEntries.filter(([key]) => key === field);
            const actual = await indexRows(repository, `p.${field}`);
            expect(actual, `${kind} ${field} rows`).toEqual(expectedField.map(([, ...row]) => JSON.stringify(row)));
            const terms = new Set(["absent", "1", ...oldAndNew.filter(([key]) => key === field).map(([, value]) => value)]);
            await Promise.all([...terms].map(async (term) => {
              const hits = expectedField.filter(([, value]) => value === term).map(([, , , slug]) => slug);
              const { data } = await query.from<SourceRecord, typeof field>("p").where(field, "eq", term).exec();
              expect(data.map(({ slug }) => slug).sort(), `${kind} ${field} eq ${term}`).toEqual([...new Set(hits)].sort());
              if (field !== "g.name" || !canJoin || (kind === "full" && !scenario.fixedLinks)) return;
              const single = type.startsWith("hasOne");
              const joined = (g: unknown) => {
                if (!single) return [...new Set((g as Target[]).map(({ slug }) => slug))].sort();
                const target = g as Target | null;
                return target && { slug: target.slug, name: target.name };
              };
              const wanted = [...new Set(hits)].sort().map((slug) => {
                const article = input.p.find((row) => row.slug === slug)!;
                const targets = expectedTargets(input, scenario, article);
                return { slug, g: joined(single ? targets[0] ?? null : targets) };
              });
              await Promise.all((["asc", "desc"] as const).map(async (direction) => {
                const ordered = direction === "asc" ? wanted : [...wanted].reverse();
                const search = query.from<SourceRecord, "g.name" | "slug">("p").join("g")
                  .where(field, "eq", term).orderBy("slug", direction);
                const summarize = (rows: SourceRecord[]) => rows.map(({ slug, g }) => ({ slug, g: joined(g) }));
                const label = `${kind} join ${term} ${direction}`;
                expect(summarize((await search.exec()).data), label).toEqual(ordered);
                let cursor: string | undefined;
                const paged = [];
                for (let i = 0; i < ordered.length; i++) {
                  const page = await search.pageSize(1).cursor(cursor).exec();
                  expect(summarize(page.data), label).toEqual(ordered.slice(i, i + 1));
                  expect(page.pageInfo.hasNextPage, label).toBe(i + 1 < ordered.length);
                  paged.push(...page.data.map(({ slug }) => slug));
                  cursor = page.pageInfo.endCursor;
                }
                expect(new Set(paged).size, label).toBe(paged.length);
              }));
            }));
          }));
        }
        previousRows = expected;
        before = after;
      } catch (error) {
        throw new Error(context, { cause: error });
      }
    }
  });
}

function randomInputs(caseSeed: number, arrayLinks: boolean): Input[] {
  const pick = seeded(caseSeed);
  const key = (): Keys => pick([pick(slugs), [pick(slugs), pick(slugs), pick(slugs)]]);
  const article = (slug: string, note: number): Article => ({ slug, parent: key(), note });
  const target = (slug: string): Target => ({ slug, code: key(), meta: { code: key() }, name: pick(names), length: pick(lengths) });
  const shared = pick(slugs);
  const link = (slug: string): Link => ({ slug, owner: [shared, ...keys(key())], dest: key() });
  const first = pick(slugs);
  const second = pick(slugs.filter((slug) => slug !== first));
  const third = slugs.find((slug) => slug !== first && slug !== second)!;
  const reorder = pick([[first, second], [second, first]]);
  const initial = {
    p: [{ slug: first, parent: reorder, note: 0 }, article(second, 0)],
    t: [target(first), target(second)],
    m: [link(first), link(second)],
  };
  const added = { p: [...initial.p, article(third, 1)], t: [...initial.t, target(third)], m: [...initial.m, link(third)] };
  const reordered = { ...added, p: [{ ...added.p[0], parent: [...reorder].reverse() }, ...added.p.slice(1)] };
  const modified = { p: [article(first, 2), ...reordered.p.slice(1)], t: [target(first), ...added.t.slice(1)],
    m: [link(first), ...added.m.slice(1)] };
  const deleted = { p: modified.p.filter(({ slug }) => slug !== second), t: modified.t.filter(({ slug }) => slug !== third),
    m: modified.m.filter(({ slug }) => slug !== second) };
  // Move the last slug so the move also preserves the original file traversal order.
  const moved = [first, third].sort().at(-1);
  const steps = [initial, added, reordered, modified, deleted,
    arrayLinks ? { ...deleted, moved } : { ...deleted, m: [link(first), ...deleted.m.slice(1)] },
    { ...deleted, p: [article(first, 3), article(second, 3)], t: [...deleted.t, target(third)] }];
  const titles = [{}, { title: "" }, { title: "filled" }];
  const withTitle = <T extends { slug: string }>(row: T, offset: number) =>
    ({ ...row, ...titles[(slugs.findIndex((slug) => slug === row.slug) + offset) % titles.length] });
  const offset = pick([0, 1, 2]);
  return steps.map((input) => ({
    ...input,
    t: input.t.map((row) => withTitle(row, offset)),
    m: input.m.map((row) => withTitle(row, offset + 1)),
  }));
}

it.concurrent.each(Array.from({ length: runs }, (_, run) => run))("randomized relation updates %i", async (run) => {
  const caseSeed = (seed + Math.imul(run, 2654435761)) >>> 0;
  const scenario = {
    type: types[run % types.length],
    mode: modes[Math.floor(run / types.length) % modes.length],
    foreignKey: (["slug", "code", "meta.code"] as const)[(run + Math.floor(run / 6)) % 3],
    localKey: (["parent", "g"] as const)[(run + Math.floor(run / 6)) % 2],
    arrayLinks: types[run % types.length].endsWith("Through") && (run + Math.floor(run / 6)) % 2 !== 0,
  };
  await check({ ...scenario, fixedLinks: scenario.type.endsWith("Through") && !scenario.arrayLinks }, randomInputs(caseSeed, scenario.arrayLinks), `seed=${seed} caseSeed=${caseSeed}`);
});

const oldTarget: Target = { slug: "a", code: "a", meta: { code: "a" }, name: "red", length: 7 };
const newTarget: Target = { slug: "b", code: "b", meta: { code: "b" }, name: "blue", length: 8 };
const article = { slug: "a", parent: ["b", "a"], note: 0 };
const initial = { p: [article], t: [oldTarget], m: [] };
const both = { ...initial, t: [oldTarget, newTarget] };
const collision = { ...initial, p: [{ ...article, parent: "a" }] };

it.each([
  { label: "review13 1.1 priority addition", type: "hasOne", localKey: "parent", inputs: [initial, both] },
  { label: "review13 1.2 key reordering", type: "hasOne", localKey: "parent",
    inputs: [{ ...both, p: [{ ...article, parent: ["a", "b"] }] }, both] },
  { label: "review13 2.1 raw key length", type: "belongsTo", localKey: "g",
    inputs: [collision, { ...collision, p: [{ ...collision.p[0], note: 1 }] }] },
] as const)("$label", ({ label, type, localKey, inputs }) =>
  check({ type, localKey, mode: "custom", foreignKey: "slug" }, inputs, label));

it.each(["hasOneThrough", "hasManyThrough"] as const)("review14 2.2 joins %s from an unsorted fixed file", (type) => {
  const input: Input = {
    p: [{ slug: "p", parent: "x", note: 1 }, { slug: "q", parent: "x", note: 1 }],
    t: [{ ...oldTarget, name: "Apple" }, { ...newTarget, name: "Berry" }],
    m: [{ slug: "b", owner: "x", dest: "b" }, { slug: "a", owner: "x", dest: "a" }],
  };
  return check({ type, mode: "index", foreignKey: "slug", localKey: "parent", fixedLinks: true },
    [input, { ...input, p: [{ ...input.p[0], note: 2 }, input.p[1]] }], "review14 2.2");
});
