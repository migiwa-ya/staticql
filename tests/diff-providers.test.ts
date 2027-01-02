import { execFileSync, execSync } from "child_process";
import { afterEach, expect, it, vi } from "vitest";
import { GitDiffProvider, GitHubDiffProvider } from "../src/diff/providers/index.js";

vi.mock("child_process", () => ({ execSync: vi.fn(), execFileSync: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("allows subclasses to define prefix and runGit", async () => {
  class PrefixProvider extends GitDiffProvider {
    prefix = "subclass/";
  }
  class RunGitProvider extends GitDiffProvider {
    runGit = vi.fn();
  }
  vi.mocked(execFileSync).mockReturnValueOnce("site/\n").mockReturnValueOnce("content");
  const prefixProvider = new PrefixProvider(".");
  await expect(prefixProvider.gitShow("HEAD", "a.md")).resolves.toBe("content");
  expect(execFileSync).toHaveBeenLastCalledWith("git", ["show", "HEAD:site/a.md", "--"], expect.anything());
  expect(prefixProvider.prefix).toBe("subclass/");

  vi.mocked(execFileSync).mockReturnValue("");
  const runGitProvider = new RunGitProvider(".");
  await expect(runGitProvider.diffLines("main", "HEAD")).resolves.toEqual([]);
  expect(runGitProvider.runGit).not.toHaveBeenCalled();
});

it("passes Git arguments directly and rejects invalid refs before running Git", async () => {
  const provider = new GitDiffProvider(".");
  const file = "dir/a & b.md";
  vi.mocked(execFileSync).mockReturnValue("");
  await provider.gitShow("topic/branch", file);
  expect(execFileSync).toHaveBeenCalledWith("git", ["show", "topic/branch:" + file, "--"], expect.objectContaining({ cwd: "." }));
  for (const ref of ["-flag"]) {
    await expect(provider.gitShow(ref, file)).rejects.toThrow();
    await expect(provider.diffLines(ref, "HEAD")).rejects.toThrow();
    await expect(provider.diffLines("main", ref)).rejects.toThrow();
  }
  expect(execSync).not.toHaveBeenCalled();
  expect(execFileSync).toHaveBeenCalledTimes(2);
});

it("reads NUL-delimited Git paths and allows output over 1 MB", async () => {
  const file = "日本語/a\tb\n c.md";
  const entries = Array.from({ length: 16000 }, (_, index) => ({
    status: "A", path: `${index}/${file}${"x".repeat(70)}`,
  }));
  const diff = entries.map(({ status, path }) => [status, path, ""].join("\0")).join("");
  const content = "x".repeat(1_200_000);
  vi.mocked(execSync).mockReturnValue('A\t"\\346\\227\\245.md"\n');
  vi.mocked(execFileSync).mockImplementation((_cmd, args, options) => {
    if (!Array.isArray(args) || args[0] === "fetch" || args[0] === "rev-parse") return "";
    const output = args[0] === "show" ? content : diff;
    const limit = (options as { maxBuffer?: number }).maxBuffer ?? 1024 * 1024;
    if (Buffer.byteLength(output) > limit) throw new Error("maxBuffer exceeded");
    return output;
  });
  const provider = new GitDiffProvider(".");
  await expect(provider.diffLines("origin/main", "HEAD")).resolves.toEqual(entries);
  expect(execFileSync).toHaveBeenNthCalledWith(1, "git", ["fetch", "origin", "main"], expect.anything());
  expect(execFileSync).toHaveBeenNthCalledWith(2, "git", ["diff", "--name-status", "-z", "--diff-filter=ADM", "--no-renames", "--relative", "origin/main..HEAD", "--"], expect.anything());
  await expect(provider.gitShow("HEAD", file)).resolves.toBe(content);
});

it("maps GitHub rename, copy and change statuses", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ files: [
    { status: "renamed", previous_filename: "old.md", filename: "new.md" },
    { status: "copied", filename: "copy.md" },
    { status: "changed", filename: "change.md" },
  ] })));
  await expect(new GitHubDiffProvider({ repo: "org/repo" }).diffLines("main", "HEAD")).resolves.toEqual([
    { status: "D", path: "old.md" },
    { status: "A", path: "new.md" },
    { status: "A", path: "copy.md" },
    { status: "M", path: "change.md" },
  ]);
});

it("encodes GitHub content path segments and ref", async () => {
  const fetchMock = vi.fn(async () => new Response("content"));
  vi.stubGlobal("fetch", fetchMock);
  await new GitHubDiffProvider({ repo: "org/repo" }).gitShow("topic/a&b", "p/日 #%.md");
  expect(fetchMock).toHaveBeenCalledWith(
    "https://api.github.com/repos/org/repo/contents/p/%E6%97%A5%20%23%25.md?ref=topic%2Fa%26b",
    expect.anything()
  );
});

it("encodes both GitHub comparison refs", async () => {
  const fetchMock = vi.fn(async () => Response.json({ files: [] }));
  vi.stubGlobal("fetch", fetchMock);
  await new GitHubDiffProvider({ repo: "org/repo" }).diffLines("base/a?b", "feat/#1");
  expect(fetchMock).toHaveBeenCalledWith(
    "https://api.github.com/repos/org/repo/compare/base%2Fa%3Fb...feat%2F%231",
    expect.anything()
  );
});

it.each([["HEAD~1", ""], ["", "HEAD"]])("passes empty comparison refs (%j, %j) to Git", async (base, head) => {
  vi.mocked(execFileSync).mockReturnValue("");
  await expect(new GitDiffProvider(".").diffLines(base, head)).resolves.toEqual([]);
  expect(execFileSync).toHaveBeenLastCalledWith(
    "git", ["diff", "--name-status", "-z", "--diff-filter=ADM", "--no-renames", "--relative", base + ".." + head, "--"],
    expect.anything()
  );
});

it.each([299, 300, 301])("checks the GitHub comparison file limit at %i files", async (count) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    files: Array.from({ length: count }, (_, i) => ({ status: "modified", filename: `${i}.md` })),
  })));

  const result = new GitHubDiffProvider({ repo: "org/repo" }).diffLines("main", "HEAD");
  if (count < 300) await expect(result).resolves.toHaveLength(count);
  else await expect(result).rejects.toThrow(/may be truncated.*full index rebuild or use GitDiffProvider/i);
});

it.each([undefined, "test-token"])("sends GitHub compare and contents headers for token %j", async (token) => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ files: [] }))
    .mockResolvedValueOnce(new Response("content"));
  vi.stubGlobal("fetch", fetchMock);
  const provider = new GitHubDiffProvider({ repo: "org/repo", token });

  await provider.diffLines("main", "HEAD");
  await provider.gitShow("HEAD", "post.md");

  const compare = new Headers(fetchMock.mock.calls[0][1]?.headers);
  const contents = new Headers(fetchMock.mock.calls[1][1]?.headers);
  expect(compare.get("Accept")).toBe("application/vnd.github.v3+json");
  expect(contents.get("Accept")).toBe("application/vnd.github.v3.raw");
  const authorization = token ? `token ${token}` : null;
  expect(compare.get("Authorization")).toBe(authorization);
  expect(contents.get("Authorization")).toBe(authorization);
});

it.each([
  [{ message: "Comparison unavailable" }, "Comparison unavailable"],
  [{}, "403"],
])("reports GitHub compare errors from response %j", async (body, detail) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status: 403 })));
  const provider = new GitHubDiffProvider({ repo: "org/repo" });
  await expect(provider.diffLines("main", "HEAD"))
    .rejects.toThrow(`GitHub API error fetching diff compare: ${detail}`);
});

it("rejects a GitHub contents 404", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
  const provider = new GitHubDiffProvider({ repo: "org/repo" });
  await expect(provider.gitShow("HEAD", "missing.md"))
    .rejects.toThrow("GitHub API error fetching file missing.md@HEAD: 404");
});

it("maps a GitHub removal to a deletion", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    files: [{ status: "removed", filename: "removed.md" }],
  })));
  await expect(new GitHubDiffProvider({ repo: "org/repo" }).diffLines("main", "HEAD"))
    .resolves.toEqual([{ status: "D", path: "removed.md" }]);
});

it("returns an empty GitHub diff when files is absent", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "identical" })));
  await expect(new GitHubDiffProvider({ repo: "org/repo" }).diffLines("main", "HEAD"))
    .resolves.toEqual([]);
});

it("maps a GitHub rename without previous_filename to an addition", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    files: [{ status: "renamed", filename: "new.md" }],
  })));
  await expect(new GitHubDiffProvider({ repo: "org/repo" }).diffLines("main", "HEAD"))
    .resolves.toEqual([{ status: "A", path: "new.md" }]);
});

it("reads the Git working directory prefix only once per provider", async () => {
  vi.mocked(execFileSync).mockImplementation((_command, args) =>
    args?.[0] === "rev-parse" ? "site/\n" : "content"
  );
  const provider = new GitDiffProvider("site");

  await provider.gitShow("base", "g/a.json");
  await provider.gitShow("head", "g/a.json");

  expect(vi.mocked(execFileSync).mock.calls.map(([, args]) => args)).toEqual([
    ["rev-parse", "--show-prefix"],
    ["show", "base:site/g/a.json", "--"],
    ["show", "head:site/g/a.json", "--"],
  ]);
});
