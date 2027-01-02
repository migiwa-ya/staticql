import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiffEntry, StaticQLConfig } from "../src/index.js";
import { extractDiff } from "../src/diff/extractDiff.js";
import { FsRepository } from "../src/repository/FsRepository.js";

export function seeded(seed: number) {
  let state = seed;
  return <T>(items: readonly T[]): T => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return items[Math.floor(state / 2 ** 32 * items.length)];
  };
}

export async function inWorkspace(run: (repo: (name: string) => FsRepository) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "staticql-property-"));
  try {
    await run((name) => new FsRepository(join(root, name)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export const source = (pattern: string, index: StaticQLConfig["sources"][string]["index"] = {}) => ({
  type: "json",
  pattern,
  schema: { type: "object" },
  index,
});

export async function writeJson(repo: FsRepository, files: Record<string, unknown>) {
  await Promise.all(Object.entries(files).map(([path, value]) => repo.writeFile(path, JSON.stringify(value))));
}

export async function indexFiles(repo: FsRepository, directory = "index"): Promise<Record<string, string>> {
  if (!await repo.exists(directory)) return {};
  return Object.fromEntries(await Promise.all(
    (await repo.listFiles(directory)).map(async (path) => [path, await repo.readFile(path)])
  ));
}

export function fileDiff<T>(
  config: StaticQLConfig, path: string, before: T | undefined, after: T | undefined,
  options: {
    encode?: (value: T) => string;
    customIndexers?: Parameters<typeof extractDiff>[0]["customIndexers"];
  } = {},
) {
  const { encode = JSON.stringify, customIndexers } = options;
  const status: DiffEntry["status"] = before === undefined ? "A" : after === undefined ? "D" : "M";
  return extractDiff({
    config, customIndexers, baseDir: ".", baseRef: "before", headRef: "after",
    diffProvider: {
      diffLines: async () => [{ status, path }],
      gitShow: async (ref) => {
        const value = ref === "before" ? before : after;
        if (value === undefined) throw new Error(`Missing ${ref} version of ${path}`);
        return encode(value);
      },
    },
  });
}

export async function indexRows(repo: FsRepository, sourceField: string) {
  const files = await indexFiles(repo, `index/${sourceField}`);
  return Object.entries(files).flatMap(([path, content]) =>
    path.startsWith(`index/${sourceField}/`) && path.endsWith("/_index.jsonl")
      ? content.split("\n").filter(Boolean).flatMap((line) => {
        const { v, vs, ref } = JSON.parse(line);
        return Object.keys(ref).map((slug) => JSON.stringify([v, vs, slug]));
      })
      : []
  ).sort();
}
