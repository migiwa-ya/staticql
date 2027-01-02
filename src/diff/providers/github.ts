import type { DiffProvider, DiffLine } from "./index.js";

export interface GitHubDiffProviderOptions {
  repo: string;
  token?: string;
}

export class GitHubDiffProvider implements DiffProvider {
  private repo: string;
  private token?: string;

  constructor(options: GitHubDiffProviderOptions) {
    this.repo = options.repo;
    this.token = options.token;
  }

  private get headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
    };
    if (this.token) {
      headers.Authorization = `token ${this.token}`;
    }
    return headers;
  }

  async diffLines(baseRef: string, headRef: string): Promise<DiffLine[]> {
    const url = `https://api.github.com/repos/${this.repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`;
    const res = await fetch(url, { headers: this.headers });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(
        `GitHub API error fetching diff compare: ${
          (data && data.message) || res.status
        }`
      );
    }
    if (!Array.isArray(data.files)) {
      return [];
    }
    if (data.files.length >= 300) {
      throw new Error(
        "The GitHub comparison reached the 300-file limit and may be truncated. Run a full index rebuild or use GitDiffProvider."
      );
    }
    const lines: DiffLine[] = [];
    for (const file of data.files) {
      switch (file.status) {
        case "renamed":
          if (typeof file.previous_filename === "string") {
            lines.push({ status: "D", path: file.previous_filename });
          }
          lines.push({ status: "A", path: file.filename });
          break;
        case "added":
        case "copied":
          lines.push({ status: "A", path: file.filename });
          break;
        case "removed":
          lines.push({ status: "D", path: file.filename });
          break;
        case "modified":
        case "changed":
          lines.push({ status: "M", path: file.filename });
          break;
      }
    }
    return lines;
  }

  async gitShow(rev: string, filePath: string): Promise<string> {
    const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${this.repo}/contents/${encodedPath}?ref=${encodeURIComponent(rev)}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3.raw",
    };
    if (this.token) {
      headers.Authorization = `token ${this.token}`;
    }
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(
        `GitHub API error fetching file ${filePath}@${rev}: ${res.status}`
      );
    }
    return await res.text();
  }
}
