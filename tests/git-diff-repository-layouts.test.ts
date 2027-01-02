import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extractDiff } from "../src/diff/extractDiff.js";
import { GitDiffProvider } from "../src/diff/providers/index.js";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    execFileSync: (command: string, args: string[], options: { cwd: string; encoding: "utf8" }) =>
      actual.execFileSync(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] }),
  };
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", [
    "-c", "user.name=StaticQL", "-c", "user.email=staticql@example.test", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let temp: string;
let root: string;
let baseRef: string;
let headRef: string;
const file = "site/g/a.json";
const config = { sources: { g: { type: "json", pattern: "g/*.json", schema: {}, index: { name: {} } } } };
const expected = [{
  status: "M", source: "g", slug: "a",
  fields: { name: ["New"], slug: "a" },
  oldFields: { name: ["Old"], slug: "a" },
}];

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "staticql-git-layouts-"));
  root = join(temp, "root");
  mkdirSync(join(root, "site", "g"), { recursive: true });
  git(root, "init", "--quiet", "--template=", "--initial-branch=main");
  writeFileSync(join(root, file), '{"name":"Old"}');
  git(root, "add", ".");
  baseRef = git(root, "commit-tree", git(root, "write-tree"), "-m", "base");
  writeFileSync(join(root, file), '{"name":"New"}');
  git(root, "add", ".");
  headRef = git(root, "commit-tree", git(root, "write-tree"), "-p", baseRef, "-m", "head");
  git(root, "update-ref", "refs/heads/main", headRef);

  const origin = join(temp, "origin.git");
  git(temp, "clone", "--bare", "--quiet", root, origin);
  git(root, "remote", "add", "origin", origin);
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

it.each(["root", "site"])("extracts relative baseDir changes with an explicit Git provider at %s", async (location) => {
  const diffProvider = new GitDiffProvider(location === "root" ? root : join(root, "site"));
  await expect(extractDiff({ baseRef, headRef, baseDir: relative(process.cwd(), join(root, "site")), config, diffProvider })).resolves.toEqual(expected);
});

it.each(["root", "subdirectory", "worktree", "symlink", "bare"])(
  "lists and reads Git changes from a %s",
  async (layout) => {
    let cwd = root;
    let relativeFile = file;
    if (layout === "subdirectory") {
      cwd = join(root, "site");
      relativeFile = "g/a.json";
    } else if (layout === "worktree") {
      cwd = join(temp, "worktree");
      git(root, "worktree", "add", "--quiet", "--detach", cwd, headRef);
      cwd = join(cwd, "site");
      relativeFile = "g/a.json";
    } else if (layout === "symlink") {
      cwd = join(temp, "link");
      symlinkSync(join(root, "site"), cwd, "dir");
      relativeFile = "g/a.json";
    } else if (layout === "bare") {
      cwd = join(temp, "bare.git");
      git(temp, "clone", "--bare", "--quiet", root, cwd);
      git(cwd, "remote", "set-url", "origin", join(temp, "origin.git"));
    }

    const provider = new GitDiffProvider(cwd);
    await expect(provider.diffLines(baseRef, headRef)).resolves.toEqual([{ status: "M", path: relativeFile }]);
    await expect(provider.gitShow(baseRef, relativeFile)).resolves.toBe('{"name":"Old"}');
    await expect(provider.gitShow(headRef, relativeFile)).resolves.toBe('{"name":"New"}');
  }
);
