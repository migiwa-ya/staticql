import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { extractDiff } from "../src/diff/extractDiff.js";
import { GitDiffProvider } from "../src/diff/providers/index.js";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    execFileSync: (command: string, args: string[], options: { cwd: string; encoding: "utf8" }) =>
      args[0] === "fetch" ? "" : actual.execFileSync(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] }),
  };
});

it("extracts Git changes relative to a repository subdirectory", async () => {
  const root = mkdtempSync(join(tmpdir(), "staticql-git-subdir-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "--template=");
    mkdirSync(join(root, "site", "g"), { recursive: true });
    mkdirSync(join(root, "g"));
    writeFileSync(join(root, "site/g/a.json"), '{"name":"Old"}');
    writeFileSync(join(root, "g/outside.json"), '{"name":"Old"}');
    git("add", ".");
    const baseRef = git("write-tree");
    writeFileSync(join(root, "site/g/a.json"), '{"name":"New"}');
    writeFileSync(join(root, "g/outside.json"), '{"name":"New"}');
    git("add", ".");
    const headRef = git("write-tree");

    const rootProvider = new GitDiffProvider(root);
    await expect(rootProvider.diffLines(baseRef, headRef)).resolves.toEqual([
      { status: "M", path: "g/outside.json" },
      { status: "M", path: "site/g/a.json" },
    ]);
    await expect(rootProvider.gitShow(headRef, "site/g/a.json")).resolves.toBe('{"name":"New"}');

    const baseDir = join(root, "site");
    await expect(extractDiff({
      baseRef, headRef, baseDir,
      config: { sources: { g: { type: "json", pattern: "g/*.json", schema: {}, index: { name: {} } } } },
    })).resolves.toEqual([{
      status: "M", source: "g", slug: "a",
      fields: { name: ["New"], slug: "a" },
      oldFields: { name: ["Old"], slug: "a" },
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a repeated site directory relative to a symlinked Git work directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "staticql-git-nested-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "--template=");
    mkdirSync(join(root, "site/site/g"), { recursive: true });
    writeFileSync(join(root, "site/site/g/a.json"), '{"name":"Old"}');
    git("add", ".");
    const baseRef = git("write-tree");
    rmSync(join(root, "site/site/g/a.json"));
    git("add", "-A");
    const headRef = git("write-tree");
    symlinkSync(join(root, "site"), join(root, "alias"), "dir");
    for (const cwd of [root, join(root, "site"), join(root, "alias")]) {
      await expect(extractDiff({
        baseRef, headRef, baseDir: relative(process.cwd(), join(root, "site")),
        diffProvider: new GitDiffProvider(cwd),
        config: { sources: {
          nested: { type: "json", pattern: "site/g/*.json", schema: {}, index: { name: {} } },
          direct: { type: "json", pattern: "g/*.json", schema: {}, index: { name: {} } },
        } },
      })).resolves.toEqual([{ status: "D", source: "nested", slug: "a", fields: { slug: "a", name: ["Old"] } }]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
