import { describe, expect, it, vi } from "vitest";
import { SourceConfigResolver } from "../src/SourceConfigResolver.js";
import { SourceLoader } from "../src/SourceLoader.js";
import { R2Repository, type R2Bucket } from "../src/repository/R2Repository.js";
import { defaultValidator } from "../src/validator/defaultValidator.js";

const filePath = "data/items.json";
const resolver = new SourceConfigResolver({
  items: { type: "json", pattern: filePath, schema: { type: "object", required: ["name"] } },
});

function loaderFor(content: unknown) {
  const text = JSON.stringify(content);
  const object = {
    body: new Response(text).body!,
    text: async () => text,
    arrayBuffer: async () => new Response(text).arrayBuffer(),
  };
  const bucket: R2Bucket = {
    get: vi.fn(async (key: string) => key === filePath ? object : null),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
  };
  return new SourceLoader(new R2Repository(bucket), resolver, defaultValidator);
}

describe.each([
  { kind: "array", content: [{ slug: "valid", name: "Valid" }, { slug: "items" }] },
  { kind: "single record", content: {} },
])("schema validation for a $kind source", ({ content }) => {
  const error = "Missing required field: 'items.name'";

  it("rejects invalid records in load", async () => {
    await expect(loaderFor(content).load(filePath, resolver.resolveOne("items"))).rejects.toThrow(error);
  });

  it("rejects invalid records in loadBySlug", async () => {
    await expect(loaderFor(content).loadBySlug("items", "items")).rejects.toThrow(error);
  });

  it("rejects invalid records in loadBySlugs", async () => {
    await expect(loaderFor(content).loadBySlugs("items", ["items"])).rejects.toThrow(error);
  });
});

it("reports a missing slug in an array source", async () => {
  const loader = loaderFor([{ slug: "present", name: "Present" }]);

  await expect(loader.loadBySlug("items", "missing"))
    .rejects.toThrow("Slug 'missing' not found in file: data/items.json");
});
