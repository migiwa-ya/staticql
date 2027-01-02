import { execFileSync } from "child_process";

import type { DiffProvider, DiffLine } from "./index.js";

function validateRef(ref: string): void {
  if (ref.startsWith("-")) throw new Error("Invalid Git ref: " + ref);
}

export class GitDiffProvider implements DiffProvider {
  private prefix?: string;

  constructor(readonly baseDir: string) {}

  private runGit(args: string[]): string {
    return execFileSync("git", args, {
      encoding: "utf8",
      cwd: this.baseDir,
      maxBuffer: 64 * 1024 * 1024,
    });
  }

  async diffLines(baseRef: string, headRef: string): Promise<DiffLine[]> {
    validateRef(baseRef);
    validateRef(headRef);
    this.runGit(["fetch", "origin", "main"]);
    const output = this.runGit([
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
    this.prefix ??= this.runGit(["rev-parse", "--show-prefix"]).replace(/\n$/, "");
    return this.runGit(["show", rev + ":" + this.prefix + filePath, "--"]);
  }
}
