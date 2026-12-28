import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineStaticQL, StaticQLConfig } from "../src/index.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { SourceRecord } from "../src/types.js";
import { PrefixIndexDepth } from "../src/utils/typs.js";
import { decodeCursor, encodeCursor } from "../src/utils/pagenation.js";

type Post = SourceRecord & { tags: string[]; name: string };
type Lines = [slug: string, tags: string[]][];
const depths = [1, 2, 3] as const;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fileURLToPath(new URL(".", import.meta.url)), ".tmp-multi-value-cursor-"));
  fs.mkdirSync(path.join(root, "p"));
  fs.mkdirSync(path.join(root, "s"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function config(depth: PrefixIndexDepth): StaticQLConfig {
  return { sources: {
    p: {
      type: "markdown", pattern: "p/*.md",
      schema: { type: "object", required: ["name"], properties: {
        name: { type: "string" }, tags: { type: "array", items: { type: "string" } },
      } },
      index: { name: {}, tags: { indexDepth: depth } },
    },
    s: {
      type: "markdown", pattern: "s/*.md",
      schema: { type: "object", properties: { rel: { type: "array", items: { type: "string" } } } },
      relations: { r: { type: "hasMany", to: "p", localKey: "rel", foreignKey: "slug" } },
      index: { "r.tags": { indexDepth: depth } },
    },
  } };
}

async function fixture(depth: PrefixIndexDepth, posts: Lines, rels: Lines = []) {
  for (const [slug, tags] of posts) {
    fs.writeFileSync(path.join(root, "p", `${slug}.md`),
      `---\nname: ${slug}\ntags: ${JSON.stringify(tags)}\n---\n`);
  }
  for (const [slug, rel] of rels) {
    fs.writeFileSync(path.join(root, "s", `${slug}.md`), `---\nrel: ${JSON.stringify(rel)}\n---\n`);
  }
  const sq = defineStaticQL(config(depth))({ repository: new FsRepository(root) });
  await sq.saveIndexes();
  return sq;
}

/**
 * Follow cursors to the end and list the slug of every index line.
 * peek() is used because exec() returns a record once per page even if the page
 * holds several of its lines. The page limit turns an endless walk into a failure.
 */
async function walk(
  sq: Awaited<ReturnType<typeof fixture>>, source: string, key: string, pageSize: number,
  order: "asc" | "desc", direction: "after" | "before"
) {
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const query = sq.from<Post, string>(source).orderBy(key, order).pageSize(pageSize);
    // Without a cursor value, "before" starts from the last page.
    const { page, pageInfo } = await query.cursor(cursor, direction).peek();
    pages.push(page.flatMap((line) => Object.keys(line.ref)));
    if (!(direction === "after" ? pageInfo.hasNextPage : pageInfo.hasPreviousPage)) {
      return (direction === "after" ? pages : pages.reverse()).flat();
    }
    cursor = direction === "after" ? pageInfo.endCursor : pageInfo.startCursor;
  }
  throw new Error(`did not finish: ${pages.slice(0, 6).join(" -> ")}`);
}

describe("cursor pagination ordered by a field with several values", () => {
  // Lines in ascending order: a:p1, b:p2, c:p1, d:p3, e:p4
  const posts: Lines = [["p1", ["a", "c"]], ["p2", ["b"]], ["p3", ["d"]], ["p4", ["e"]]];
  const ascending = ["p1", "p2", "p1", "p3", "p4"];

  for (const depth of depths) {
    for (const order of ["asc", "desc"] as const) {
      for (const direction of ["after", "before"] as const) {
        it(`reaches every index line (depth ${depth}, ${order}, ${direction})`, async () => {
          const sq = await fixture(depth, posts);
          const expected = order === "asc" ? ascending : [...ascending].reverse();
          for (const pageSize of [1, 2, 3, 4, 5]) {
            expect(await walk(sq, "p", "tags", pageSize, order, direction)).toEqual(expected);
          }
        });
      }
    }
  }

  it("tells apart values that share an index file", async () => {
    // depth 1: every value is stored under the same prefix
    const sq = await fixture(1, [["p1", ["aa", "ac"]], ["p2", ["ab"]], ["p3", ["ad"]]]);
    for (const pageSize of [1, 2, 3]) {
      expect(await walk(sq, "p", "tags", pageSize, "asc", "after")).toEqual(["p1", "p2", "p1", "p3"]);
      expect(await walk(sq, "p", "tags", pageSize, "asc", "before")).toEqual(["p1", "p2", "p1", "p3"]);
    }
  });

  it("tells apart the same value coming from different related records", async () => {
    // Lines of s.r.tags: x(p1):s1, x(p2):s1, y(p2):s1, z(p3):s2
    const sq = await fixture(1, [["p1", ["x"]], ["p2", ["x", "y"]], ["p3", ["z"]]],
      [["s1", ["p1", "p2"]], ["s2", ["p3"]]]);
    for (const pageSize of [1, 2, 3]) {
      expect(await walk(sq, "s", "r.tags", pageSize, "asc", "after")).toEqual(["s1", "s1", "s1", "s2"]);
      expect(await walk(sq, "s", "r.tags", pageSize, "desc", "after")).toEqual(["s2", "s1", "s1", "s1"]);
    }
  });

  it("still accepts cursors issued without the value", async () => {
    const sq = await fixture(1, posts);
    const query = () => sq.from<Post, string>("p").orderBy("tags").pageSize(1);
    const { pageInfo } = await query().exec();
    const { slug, order, v } = decodeCursor(pageInfo.endCursor!);
    expect(v).toBe("a");
    const next = await query().cursor(encodeCursor({ slug, order })).exec();
    expect(next.data.map((item) => item.slug)).toEqual(["p2"]);
  });
});
