import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { defineStaticQL, type StaticQL, type StaticQLConfig } from "../src/index";
import { FsRepository } from "../src/repository/FsRepository";
import { HerbsRecord, RecipesRecord } from "./staticql-types";
import staticqlConfig from "./staticql.config.json";

let staticql: StaticQL;
let root: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-query-"));
  fs.cpSync(fileURLToPath(new URL("./content", import.meta.url)), path.join(root, "content"), { recursive: true });
  staticql = defineStaticQL(staticqlConfig as StaticQLConfig)({
    repository: new FsRepository(root),
  });
  await staticql.saveIndexes();
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

it("writes query indexes into the temporary fixture", () => {
  expect(fs.readdirSync(path.join(root, "index")).length).toBeGreaterThan(0);
});

describe("QueryBuilder where", () => {
  it("ANDs a later slug condition with other fields (M2)", async () => {
    const { data } = await staticql.from<HerbsRecord>("herbs")
      .where("name", "eq", "ゴボウ")
      .where("slug", "eq", "cymbopogon-citratus")
      .exec();
    expect(data).toEqual([]);
  });

  it("ANDs a leading slug condition with other fields", async () => {
    const { data } = await staticql.from<HerbsRecord>("herbs")
      .where("slug", "eq", "arctium-lappa")
      .where("name", "eq", "ゴボウ")
      .exec();
    expect(data.map((record) => record.slug)).toEqual(["arctium-lappa"]);
  });

  it("resolves hasOneThrough using target source settings", async () => {
    const { data } = await staticql.from<RecipesRecord>("recipes").join("process").exec();
    expect(data.length).toBe(2);
    expect(data.map((recipe) => recipe.process?.slug)).toEqual(["infusion", "infusion"]);
    expect(data.map((recipe) => recipe.process?.name)).toEqual(["ハーブティー", "ハーブティー"]);
  });

  it("should find herbs by 'eq' match on indexed field", async () => {
    const { data: herbs } = await staticql
      .from<HerbsRecord>("herbs")
      .where("slug", "eq", "arctium-lappa")
      .exec();

    expect(Array.isArray(herbs)).toBe(true);
    expect(herbs.length).toBe(1);
    expect(herbs[0]?.name).toBe("ゴボウ");
  });

  it("should find herbs by 'in' match on indexed relation field", async () => {
    const { data: recipes } = await staticql
      .from<RecipesRecord>("recipes")
      .join("herbs")
      .where("herbs.slug", "in", ["centella-asiatica"])
      .exec();

    expect(Array.isArray(recipes)).toBe(true);
    expect(recipes.length).toBe(1);
    expect(recipes[0].herbs?.length).toBe(2);
  });
});

describe("QueryBuilder without where", () => {
  it("should return all herbs sorted by default 'slug' index", async () => {
    const { data: herbs, pageInfo } = await staticql
      .from<HerbsRecord>("herbs")
      .exec();
    expect(herbs.map((h) => h.slug)).toEqual([
      "arctium-lappa",
      "centella-asiatica",
      "cymbopogon-citratus",
    ]);
    expect(pageInfo.hasPreviousPage).toBe(false);
    expect(pageInfo.hasNextPage).toBe(false);
    expect(pageInfo.startCursor).toBeDefined();
    expect(pageInfo.endCursor).toBeDefined();
  });
});

describe("QueryBuilder orderBy", () => {
  it("should sort herbs by 'name' ascending", async () => {
    const { data: herbs } = await staticql
      .from<HerbsRecord>("herbs")
      .orderBy("name", "asc")
      .exec();
    expect(herbs.map((h) => h.slug)).toEqual([
      "centella-asiatica",
      "arctium-lappa",
      "cymbopogon-citratus",
    ]);
  });

  it("should sort herbs by 'name' descending", async () => {
    const { data: herbs } = await staticql
      .from<HerbsRecord>("herbs")
      .orderBy("name", "desc")
      .exec();
    expect(herbs.map((h) => h.slug)).toEqual([
      "cymbopogon-citratus",
      "arctium-lappa",
      "centella-asiatica",
    ]);
  });
});

describe("QueryBuilder pagination", () => {
  it("should paginate results with cursors and pageInfo", async () => {
    const first = await staticql
      .from<HerbsRecord>("herbs")
      .orderBy("name", "asc")
      .pageSize(2)
      .exec();
    expect(first.data.map((h) => h.slug)).toEqual([
      "centella-asiatica",
      "arctium-lappa",
    ]);
    expect(first.pageInfo.hasPreviousPage).toBe(false);
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(first.pageInfo.startCursor).toBeDefined();
    expect(first.pageInfo.endCursor).toBeDefined();

    const second = await staticql
      .from<HerbsRecord>("herbs")
      .orderBy("name", "asc")
      .pageSize(2)
      .cursor(first.pageInfo.endCursor!)
      .exec();
    expect(second.data.map((h) => h.slug)).toEqual(["cymbopogon-citratus"]);
    expect(second.pageInfo.hasPreviousPage).toBe(true);
    expect(second.pageInfo.hasNextPage).toBe(false);
  });
});

describe("QueryBuilder faild where to without index", () => {
  it("should throw when filtering on a non-indexed field", async () => {
    await expect(
      staticql
        .from<HerbsRecord, string>("herbs")
        .where("overview", "eq", "ゴボウの概要")
        .exec()
    ).rejects.toThrow(
      `[herbs] needs index: [{"field":"overview","op":"eq","value":"ゴボウの概要"}]`
    );
  });
});
