import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineStaticQL, type StaticQLConfig } from "../src/index.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { SourceConfigResolver } from "../src/SourceConfigResolver.js";
import type { SourceRecord } from "../src/types.js";
import type { PrefixIndexLine } from "../src/utils/typs.js";

describe("single-file sources (#51)", () => {
  const temporaryDirs: string[] = [];

  afterEach(() => {
    for (const dir of temporaryDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "without an explicit slug", frontmatter: "title: About" },
    { name: "with a different explicit slug", frontmatter: "title: About\nslug: custom" },
  ])("uses the file name for queries and indexes $name", async ({ frontmatter }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-single-file-"));
    temporaryDirs.push(dir);
    const repository = new FsRepository(dir);
    await repository.writeFile("content/about.md", `---\n${frontmatter}\n---\nAbout page`);
    const config: StaticQLConfig = {
      sources: {
        pages: {
          type: "markdown",
          pattern: "content/about.md",
          schema: {
            type: "object",
            properties: { title: { type: "string" }, slug: { type: "string" } },
            required: ["title", "slug"],
          },
          index: { slug: {} },
        },
      },
    };
    const staticql = defineStaticQL(config)({ repository });

    expect(await repository.listFiles("content/about.md")).toEqual(["content/about.md"]);
    await staticql.saveIndexes();

    const result = await staticql.from("pages").exec();
    expect(result.data.map((record) => record.slug)).toEqual(["about"]);
    expect((await staticql.from("pages").find("about"))?.slug).toBe("about");

    const indexFiles = (await repository.listFiles("index/pages.slug"))
      .filter((file) => path.basename(file) === "_index.jsonl");
    expect(indexFiles).toHaveLength(1);
    const lines = (await Promise.all(indexFiles.map((file) => repository.readFile(file))))
      .flatMap((content) => content.split("\n").filter(Boolean))
      .map((line) => JSON.parse(line) as PrefixIndexLine);
    expect(lines.map((line) => line.v)).toEqual(["about"]);
  });

  test.each([
    { type: "markdown", ext: "md", content: "---\nslug: post\ntitle: Title\n---\n" },
    { type: "json", ext: "json", content: '{"slug":"post","title":"Title"}' },
  ])("uses the indexed path slug when reading a $type object", async ({ type, ext, content }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-path-slug-"));
    temporaryDirs.push(dir);
    const repository = new FsRepository(dir);
    await repository.writeFile(`content/blog/post.${ext}`, content);
    const staticql = defineStaticQL({ sources: {
      posts: { type, pattern: `content/*.${ext}`, schema: {} },
    } })({ repository });
    await staticql.saveIndexes();

    await expect(staticql.from("posts").find("blog--post")).resolves.toMatchObject({ slug: "blog--post", raw: content });
    expect((await staticql.from("posts").exec()).data.map(({ slug }) => slug)).toEqual(["blog--post"]);
  });

  test("rejects a slug mismatch when reading a wildcard source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-slug-mismatch-"));
    temporaryDirs.push(dir);
    const repository = new FsRepository(dir);
    const filePath = "content/blog/post.json";
    await repository.writeFile(filePath, '{"slug":"unrelated","title":"Title"}');
    const staticql = defineStaticQL({ sources: {
      posts: { type: "json", pattern: "content/*.json", schema: {} },
    } })({ repository });

    await expect(staticql.from("posts").find("blog--post"))
      .rejects.toThrow(`Slug mismatch: expected "blog--post", got "unrelated" in ${filePath}`);
  });

  test("uses each source pattern for a cached read of the same file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-shared-file-"));
    temporaryDirs.push(dir);
    const repository = new FsRepository(dir);
    await repository.writeFile("content/blog/post.json", '{"blogSlug":"post"}');
    const staticql = defineStaticQL({ sources: {
      content: {
        type: "json", pattern: "content/*.json", schema: {},
        relations: { related: { type: "hasOne", to: "blog", localKey: "blogSlug", foreignKey: "slug" } },
      },
      blog: { type: "json", pattern: "content/blog/*.json", schema: {} },
    } })({ repository });
    await staticql.saveIndexes();

    const { data } = await staticql.from<SourceRecord & { related: SourceRecord | null }>("content")
      .join("related").exec();
    expect(data[0]).toMatchObject({ slug: "blog--post", related: { slug: "post" } });
  });

  test.each([
    { pattern: "content/about.md", filePath: "content/about.md", expected: "about" },
    { pattern: "about.md", filePath: "about.md", expected: "about" },
    { pattern: "content/*.md", filePath: "content/x.md", expected: "x" },
  ])("derives $expected from $pattern and $filePath", ({ pattern, filePath, expected }) => {
    expect(SourceConfigResolver.getSlugFromPath(pattern, filePath)).toBe(expected);
  });
});
