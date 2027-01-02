import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import ts from "typescript";

const exec = promisify(execFile);

const typeFilename = "staticql-types.d.ts";
const configPath = "tests/staticql.config.json";
let outputPath: string;

function runGenerator(config: string, output: string) {
  return exec(process.execPath, [
    "--import",
    "tsx",
    path.resolve("cli/generate-types.ts"),
    config,
    output,
  ]);
}

beforeAll(async () => {
  outputPath = fs.mkdtempSync(path.join(os.tmpdir(), "staticql-types-"));
  await runGenerator(configPath, outputPath);
});

afterAll(() => {
  fs.rmSync(outputPath, { recursive: true, force: true });
});

async function generateFixture(name: string, sources: Record<string, unknown>) {
  const fixturePath = path.join(outputPath, `${name}.json`);
  const fixtureOutput = path.join(outputPath, name);
  fs.writeFileSync(fixturePath, JSON.stringify({ sources }));
  await runGenerator(fixturePath, fixtureOutput);
  return path.join(fixtureOutput, typeFilename);
}

describe("generate-types", () => {
  it("generates HerbsRecord with relation fields", () => {
    const content = fs.readFileSync(path.join(outputPath, typeFilename), "utf-8");

    expect(content).toMatch(/export type HerbsRecord = /);
    expect(content).toMatch(/compounds\?: CompoundsRecord\[]/);
    expect(content).toMatch(/tags\?: TagsRecord\[]/);
    expect(content).toMatch(/recipes\?: RecipesRecord\[];/);
  });

  it("generates HerbsRecord with index fields", () => {
    const content = fs.readFileSync(path.join(outputPath, typeFilename), "utf-8");

    expect(content).toMatch(/export type HerbsRecord = /);
    expect(content).toMatch(/name: Index<string>;/);
    expect(content).toMatch(/compoundSlugs\?: Index<string\[]>;/);
    expect(content).toMatch(/tagSlugs: Index<string\[]>;/);
  });

  it("generates HerbsRelation_recipes as Record<string, string[]>", () => {
    const content = fs.readFileSync(path.join(outputPath, typeFilename), "utf-8");
    expect(content).toMatch(
      /export type HerbsRelation_recipes = Record<string, string\[]>;/
    );
  });

  it("generates RecipesRecord with relation fields", () => {
    const content = fs.readFileSync(path.join(outputPath, typeFilename), "utf-8");
    expect(content).toMatch(/herbs\?: HerbsRecord\[];/);
    expect(content).toMatch(/process\?: ProcessesRecord;/);
  });

  it("generates valid declarations for quoted names and schema unions", async () => {
    const file = await generateFixture("unions", {
      "blog-posts": {
        schema: {
          type: "object",
          properties: {
            "og-title": { type: "string" },
            "2nd": { type: ["integer", "boolean", "string", "null"] },
            日本語: { type: "null" },
            items: { type: "array", items: { type: ["string", "null"] } },
            mixed: {
              type: ["array", "object", "null"],
              items: { type: "integer" },
              properties: { 'nested"key': { type: "boolean" } },
            },
          },
        },
        index: { items: {}, 'mixed.nested"key': {} },
        customIndex: { "owner's-key": {}, 'a"b\\c': {} },
        relations: {
          "main-author": {
            type: "belongsTo",
            to: "2nd-source",
            localKey: "slug",
            foreignKey: "slug",
          },
          "3rd": {
            type: "hasOne",
            to: "2nd-source",
            localKey: "slug",
            foreignKey: "slug",
          },
        },
      },
      "2nd-source": {},
      nullable: { schema: { type: ["object", "null"], properties: {} } },
    });
    const program = ts.createProgram([file], {
      noEmit: true,
      strict: true,
      types: [],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(
      diagnostics.map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
      )
    ).toEqual([]);

    const content = fs.readFileSync(file, "utf-8");
    expect(content).toContain('"blog-posts": BlogPostsRecord;');
    const targetType = content.match(/"2nd-source": (\w+);/)?.[1];
    expect(targetType).toBeDefined();
    expect(content).toContain(`export type ${targetType} = SourceRecord & any;`);
    expect(content).toContain(`"main-author"?: ${targetType} | null;`);
    expect(content).toContain(
      "BlogPostsRelation_MainAuthor = Record<string, string | null>;"
    );
    expect(content).toContain("BlogPostsRelation_3rd = Record<string, string>;");
    expect(content).toContain('"og-title"?: string;');
    expect(content).toContain('"2nd"?: number | boolean | string | null;');
    expect(content).toContain("日本語?: null;");
    expect(content).toContain("items?: Index<(string | null)[]>;");
    expect(content).toContain(
      'mixed?: number[] | { "nested\\"key"?: Index<boolean> } | null'
    );
    expect(content).toContain(
      String.raw`BlogPostsCustomIndexKeys = "owner's-key" | "a\"b\\c";`
    );
    expect(content).toContain("NullableRecord = SourceRecord & ({  } | null);");
  });

  it("rejects colliding source type names", async () => {
    await expect(generateFixture("source-collision", {
      "blog-posts": {},
      blogPosts: {},
    })).rejects.toThrow(/BlogPostsRecord/);
  });

  it("requires a null check before calling toFixed on a nullable index field", async () => {
    const generated = await generateFixture("nullable-index", {
      pages: {
        pattern: "p/*.json",
        type: "json",
        schema: {
          type: "object",
          required: ["score"],
          properties: { score: { type: ["integer", "null"] } },
        },
        index: { score: {} },
      },
    });
    const file = path.join(path.dirname(generated), "use.ts");
    fs.writeFileSync(file, [
      'import type { PagesRecord } from "./staticql-types.js";',
      "declare const page: PagesRecord;",
      "page.score.toFixed();",
      "if (page.score !== null) page.score.toFixed();",
    ].join("\n"));
    const program = ts.createProgram([file], { noEmit: true, strict: true, types: [] });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      line: diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start!).line,
    }))).toEqual([{ code: 18047, line: 2 }]);
    expect(fs.readFileSync(generated, "utf-8")).toMatch(/score: Index<number> \| null\b/);
  });

  it("rejects colliding relation type names", async () => {
    const relation = { type: "hasOne", to: "posts", localKey: "slug", foreignKey: "slug" };
    await expect(generateFixture("relation-collision", {
      posts: { relations: { "main-author": relation, MainAuthor: relation } },
    })).rejects.toThrow(/PostsRelation_MainAuthor/);
  });
});

it("generates types for indexed fields named after Object properties", async () => {
  const fields = ["constructor", "toString", "valueOf", "__proto__"];
  const file = await generateFixture("object-properties", {
    p: {
      schema: { type: "object", properties: Object.fromEntries(fields.map((field) =>
        [field, { type: ["string", "null"] }])) },
      index: Object.fromEntries(fields.map((field) => [field, {}])),
    },
  });
  const content = fs.readFileSync(file, "utf-8");
  expect(ts.getPreEmitDiagnostics(ts.createProgram([file], { noEmit: true, strict: true, types: [] }))).toEqual([]);
  for (const field of fields) expect(content).toContain(`${field}?: Index<string> | null`);
});
