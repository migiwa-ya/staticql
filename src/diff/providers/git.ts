import { execFileSync } from "child_process";

import type { DiffProvider, DiffLine } from "./index.js";

function validateRef(ref: string): void {
  if (ref.startsWith("-")) throw new Error("Invalid Git ref: " + ref);
}

const prefixes = new WeakMap<GitDiffProvider, string>();

function runGit(baseDir: string, args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    cwd: baseDir,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export class GitDiffProvider implements DiffProvider {
  constructor(readonly baseDir: string) {}

  async diffLines(baseRef: string, headRef: string): Promise<DiffLine[]> {
    validateRef(baseRef);
    validateRef(headRef);
    runGit(this.baseDir, ["fetch", "origin", "main"]);
    const output = runGit(this.baseDir, [
      "diff", "--name-status", "-z", "--diff-filter=ADM", "--no-renames", "--relative",
      baseRef + ".." + headRef, "--",
    ]);
    const fields = output.split("\0");
    const lines: DiffLine[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      lines.push({ status: fields[i] as DiffLine["status"], path: fields[i + 1] });
    }
    return lines;
  }

  async gitShow(rev: string, filePath: string): Promise<string> {
    validateRef(rev);
    let prefix = prefixes.get(this);
    if (prefix === undefined) {
      prefix = runGit(this.baseDir, ["rev-parse", "--show-prefix"]).replace(/\n$/, "");
      prefixes.set(this, prefix);
    }
    return runGit(this.baseDir, ["show", rev + ":" + prefix + filePath, "--"]);
  }
}
