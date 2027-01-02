import { expect, it } from "vitest";
import { defineStaticQL } from "../src/index.js";
import type { SourceRecord } from "../src/types.js";
import { inWorkspace, seeded, source, writeJson } from "./property-fixture.js";

it.each([203, 415, 832])("matches direct filtering, sorting and cursor slices (seed %i)", async (seed) => inWorkspace(async (repo) => {
  const pick = seeded(seed);
  const values = ["", "a", "ab", "日本", "😀", "😀a", 2, 10];
  const rows = [...values, ...values, ...values.map(() => pick(values))].map((value, i) => ({
    slug: `row-${String(i).padStart(2, "0")}`, value, rank: pick(values),
  }));
  const repository = repo("query");
  const config = { sources: { p: source("p/*.json", { value: { indexDepth: ([1, 2, 3] as const)[seed % 3] }, rank: {} }) } };
  const sql = defineStaticQL(config)({ repository });
  await writeJson(repository, Object.fromEntries(rows.map(({ slug, ...row }) => [`p/${slug}.json`, row])));
  await sql.saveIndexes();
  const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const operand = String(pick(values));
  const prefix = String(pick(["", "a", "日", "😀", "1"]));
  const members = ["", "日本", "😀", "10", operand];
  const searches = [
    ...[...new Set([operand, "😀", "日本", ""])].map((term) => ({ op: "eq" as const, term })),
    { op: "startsWith" as const, term: prefix },
    { op: "in" as const, term: operand },
  ];
  for (const { op, term } of searches) {
    for (const direction of ["asc", "desc"] as const) {
      const wanted = rows.filter(({ value }) => {
        if (op === "eq") return String(value) === term;
        if (op === "startsWith") return String(value).startsWith(term);
        return members.includes(String(value));
      }).sort((a, b) => (ordinal(String(a.rank), String(b.rank)) || ordinal(a.slug, b.slug)) *
        (direction === "asc" ? 1 : -1)).map(({ slug }) => slug);
      const size = op === "eq" ? 1 : 3;
      const query = () => {
        const q = sql.from<SourceRecord, "value" | "rank">("p").orderBy("rank", direction).pageSize(size);
        return op === "in" ? q.where("value", op, members) : q.where("value", op, term);
      };
      if (!wanted.length) expect((await query().exec()).data, `${op} ${direction}: no matches`).toEqual([]);
      let cursor: string | undefined;
      for (let start = 0; start < wanted.length; start += size) {
        const step = `${op} ${direction}, offset ${start}, operands ${JSON.stringify(op === "in" ? members : term)}`;
        const page = await query().cursor(cursor).exec();
        expect(page.data.map(({ slug }) => slug), step).toEqual(wanted.slice(start, start + size));
        expect(page.pageInfo.hasNextPage, step).toBe(start + size < wanted.length);
        if (start) {
          const previous = await query().cursor(page.pageInfo.startCursor, "before").exec();
          expect(previous.data.map(({ slug }) => slug), `${step}, previous page`).toEqual(wanted.slice(start - size, start));
        }
        cursor = page.pageInfo.endCursor;
      }
    }
  }
}));
