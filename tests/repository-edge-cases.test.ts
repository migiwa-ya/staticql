import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineStaticQL, InMemoryCacheProvider, NotFoundError } from "../src/index.js";
import { CachedRepository } from "../src/repository/CachedRepository.js";
import { FetchRepository } from "../src/repository/FetchRepository.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { MultiRepository } from "../src/repository/MultiRepository.js";
import { R2Repository, type R2Bucket } from "../src/repository/R2Repository.js";
import { ScriptRepository } from "../src/repository/ScriptRepository.js";

const pattern = "pages/**/*.md";
const config = { sources: {
  pages: { type: "markdown", pattern, schema: {} },
  news: { type: "markdown", pattern, schema: {} },
  indexFiles: { type: "json", pattern: "index/shared/_index.jsonl", schema: {} },
} };
const indexRoot = "index/news.slug";
const site = "https://example.test/content/";
const fileSite = "file:///site/";
const indexLine = (slug: string, key = slug) => JSON.stringify({ v: slug, vs: slug, ref: { [key]: {} } });
const indexFiles = {
  [`${indexRoot}/_index.jsonl`]: [
    indexLine("home"), indexLine("home"), indexLine("ignored-alias", "home"), indexLine("", "empty"),
  ].join("\n"),
  [`${indexRoot}/_prefixes.jsonl`]: "0064\n",
  [`${indexRoot}/0064/_prefixes.jsonl`]: "0065\n",
  [`${indexRoot}/0064/0065/_index.jsonl`]: indexLine("deep/nested"),
};
const expectedPaths = ["pages/home.md", "pages/deep/nested.md"];

afterEach(() => vi.unstubAllGlobals());

describe("FetchRepository", () => {
  it.each(["readFile", "openFileStream"] as const)("prefers gzip and falls back on HTTP 404 via %s", async (method) => {
    const resources = new Map([
      [site + "compressed%20file.md.gz", () => new Response(new Uint8Array(gzipSync("圧縮本文")))],
      [site + "compressed%20file.md", () => new Response("different plain text")],
      [site + "plain.md", () => new Response("plain text")],
    ]);
    const fetch = vi.fn(async (url: string) => resources.get(url)?.() ?? new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const repository = new FetchRepository(site + "//", { preferGzip: true });
    const read = async (path: string) => {
      const result = await repository[method](path);
      return typeof result === "string" ? result : new Response(result).text();
    };

    await expect(read("///compressed file.md")).resolves.toBe("圧縮本文");
    await expect(read("///plain.md")).resolves.toBe("plain text");
    expect(fetch.mock.calls).toEqual([
      [site + "compressed%20file.md.gz"], [site + "plain.md.gz"], [site + "plain.md"],
    ]);
    await expect(repository.exists("///plain.md")).resolves.toBe(true);
  });

  it("reads the plain response by default even when the gzip variant is available", async () => {
    vi.stubGlobal("fetch", async (url: string) => url.endsWith(".gz")
      ? new Response(new Uint8Array(gzipSync("compressed copy")))
      : new Response("plain copy"));
    const repository = new FetchRepository();
    await expect(repository.readFile("entry.md")).resolves.toBe("plain copy");
    await expect(new Response(await repository.openFileStream("entry.md")).text()).resolves.toBe("plain copy");
  });

  it("lists deduplicated files from a named source across nested index directories", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const contents = (indexFiles as Record<string, string>)[url.slice(site.length)];
      if (contents === undefined) {
        if (url === site + indexRoot + "/0064/_index.jsonl") {
          return new Response("<h1>Not found</h1>", { status: 404 });
        }
        if (url === site + indexRoot + "/0064/0065/_prefixes.jsonl") {
          return new Response("ignored", { status: 404 });
        }
        if (url === site + indexRoot + "/0064/0065/ignored/_index.jsonl") {
          return new Response(indexLine("should-not-be-listed"));
        }
        return new Response(null, { status: 404 });
      }
      return new Response(url.endsWith("/_index.jsonl") ? contents + "\n  \n" : contents);
    });
    const repository = new FetchRepository(site);
    await expect(repository.listFiles(pattern)).resolves.toEqual([]);
    defineStaticQL(config)({ repository });
    await expect(repository.forSource("news").listFiles(pattern)).resolves.toEqual(expectedPaths);
    await expect(repository.listFiles("unconfigured/**/*.md")).resolves.toEqual([]);
  });

  it("ignores an empty slug in the listing for a single-file source", async () => {
    vi.stubGlobal("fetch", async (url: string) => url === site + "index/indexFiles.slug/_index.jsonl"
      ? new Response(indexLine("", "empty"))
      : new Response(null, { status: 404 }));
    const repository = new FetchRepository(site);
    defineStaticQL(config)({ repository });
    await expect(repository.listFiles("index/shared/_index.jsonl")).resolves.toEqual([]);
  });

  it("rejects writes and removals on the browser repository", async () => {
    const repository = new FetchRepository();
    await expect(repository.writeFile("pages/home.md", "body")).rejects.toThrow(/writeFile.*not supported/);
    await expect(repository.removeFile("pages/home.md")).rejects.toThrow(/not supported/);
    await expect(repository.removeDir("pages")).rejects.toThrow(/not supported/);
  });
});

type Script = { src: string; onload: () => void; onerror: () => void };

function scriptBrowser(onAppend?: (script: Script) => void) {
  const events = new EventTarget();
  const scripts: Script[] = [];
  let currentScript: Script | null = null;
  vi.stubGlobal("__STATICQL_SCRIPT__", undefined);
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", {
    get currentScript() { return currentScript; },
    createElement: () => ({}),
    head: {
      appendChild(script: Script) {
        scripts.push(script);
        onAppend?.(script);
      },
    },
  });
  const scriptAt = (path: string) => {
    const script = scripts.find(({ src }) => src === fileSite + path);
    if (!script) throw new Error(`Script was not requested: ${path}`);
    return script;
  };
  const execute = (script: Script, register: () => void) => {
    currentScript = script;
    try {
      register();
    } finally {
      currentScript = null;
    }
    script.onload();
  };
  const error = (filename: string, message: string, current: Script | null = null) => {
    currentScript = current;
    try {
      events.dispatchEvent(Object.assign(new Event("error"), { filename, message }));
    } finally {
      currentScript = null;
    }
  };
  return { scriptAt, execute, error };
}

describe("ScriptRepository", () => {
  it.each([{ paths: "pages/home.md" }, { paths: ["pages/home.md", 42] }])(
    "rejects invalid manifest registration ($paths)", ({ paths }) => {
      const repository = new ScriptRepository(fileSite, { absence: "manifest" });
      expect(() => repository.registerManifest(paths as unknown as string[])).toThrow("Invalid file-protocol manifest");
    },
  );

  it("rejects a loaded manifest that did not register", async () => {
    const browser = scriptBrowser();
    const repository = new ScriptRepository(fileSite, { absence: "manifest" });
    const pending = repository.exists("pages/home.md");
    browser.scriptAt("manifest.js").onload();
    await expect(pending).rejects.toThrow(/did not register.*__manifest__/);
  });

  it("rejects a missing manifest before trying to read a file", async () => {
    const browser = scriptBrowser();
    const repository = new ScriptRepository(fileSite, { absence: "manifest" });
    const pending = repository.exists("pages/home.md");
    browser.scriptAt("manifest.js").onerror();
    await expect(pending).rejects.toThrow(/Unable to load manifest\.js/);
  });

  it("distinguishes missing files from registered files that fail to load", async () => {
    const browser = scriptBrowser();
    const optional = new ScriptRepository(fileSite);
    const missing = optional.exists("missing.md");
    browser.scriptAt("missing.md.js").onerror();
    await expect(missing).resolves.toBe(false);
    const readMissing = optional.readFile("absent.md");
    browser.scriptAt("absent.md.js").onerror();
    await expect(readMissing).rejects.toBeInstanceOf(NotFoundError);
    await expect(readMissing).rejects.toHaveProperty("cause.message", "Unable to load file:///site/absent.md.js");

    const strict = new ScriptRepository(fileSite + "//", { absence: "manifest" });
    const listed = strict.exists("listed.md");
    browser.execute(browser.scriptAt("manifest.js"), () => {
      globalThis.__STATICQL_SCRIPT__!.registerManifest(["listed.md"]);
    });
    await expect(strict.exists("unlisted.md")).resolves.toBe(false);
    browser.scriptAt("listed.md.js").onerror();
    await expect(listed).rejects.toThrow("Existing manifest path failed to load: listed.md");
    await expect(listed).rejects.toHaveProperty("cause.message", "Unable to load file:///site/listed.md.js");
    await expect(strict.readFile("unlisted.md")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("keeps other scripts' runtime errors and late errors separate from successful reads", async () => {
    const browser = scriptBrowser();
    const first = new ScriptRepository(fileSite);
    const good = first.readFile("good.md");
    const second = new ScriptRepository(fileSite);
    const broken = second.exists("broken.md");
    const goodScript = browser.scriptAt("good.md.js");
    const brokenScript = browser.scriptAt("broken.md.js");

    browser.error("", "runtime failure", brokenScript);
    browser.execute(goodScript, () => globalThis.__STATICQL_SCRIPT__!.register("good.md", "good body"));
    brokenScript.onload();
    await expect(broken).rejects.toThrow(/broken\.md\.js.*runtime failure/);
    await expect(good).resolves.toBe("good body");

    const next = first.readFile("next.md");
    browser.error(goodScript.src, "late error from completed script");
    browser.execute(browser.scriptAt("next.md.js"), () =>
      globalThis.__STATICQL_SCRIPT__!.register("next.md", "next body"));
    await expect(next).resolves.toBe("next body");
    await expect(first.readFile("good.md")).resolves.toBe("good body");
  });

  it("attributes window errors by filename even when there is no current script", async () => {
    const browser = scriptBrowser();
    const repository = new ScriptRepository(fileSite);
    const pending = repository.exists("bad.md");
    const script = browser.scriptAt("bad.md.js");
    browser.error(script.src, "syntax failure");
    script.onload();
    await expect(pending).rejects.toThrow(/bad\.md\.js.*syntax failure/);
  });

  it("lists unique paths from the requested source and traverses missing index files", async () => {
    scriptBrowser((script) => script.onerror());
    const repository = new ScriptRepository(fileSite);
    await expect(repository.listFiles(pattern)).resolves.toEqual([]);
    defineStaticQL(config)({ repository });
    for (const [path, body] of Object.entries(indexFiles)) repository.register(path, body);
    await expect(repository.listFiles("unconfigured/**/*.md")).resolves.toEqual([]);
    await expect(repository.forSource("news").listFiles(pattern)).resolves.toEqual(expectedPaths);
  });

  it("ignores entries without a nonempty slug in a single-file listing", async () => {
    scriptBrowser((script) => script.onerror());
    const repository = new ScriptRepository(fileSite);
    defineStaticQL(config)({ repository });
    repository.register("index/indexFiles.slug/_index.jsonl",
      [indexLine("", "empty"), '{"ref":{"missing":{}}}'].join("\n"));
    await expect(repository.listFiles("index/shared/_index.jsonl")).resolves.toEqual([]);
  });

  it.each(["_index.jsonl", "_prefixes.jsonl"])("propagates runtime errors while listing %s", async (file) => {
    const browser = scriptBrowser((script) => {
      if (script.src === fileSite + indexRoot + "/" + file + ".js") {
        browser.error(script.src, "listing script failed");
        script.onload();
      } else {
        script.onerror();
      }
    });
    const repository = new ScriptRepository(fileSite);
    defineStaticQL(config)({ repository });
    if (file === "_prefixes.jsonl") repository.register(`${indexRoot}/_index.jsonl`, "");
    await expect(repository.forSource("news").listFiles(pattern)).rejects.toThrow("listing script failed");
  });
});

async function withDirectory(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "staticql-repository-edges-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("MultiRepository", () => {
  it("reports missing read and listing destinations from an unassigned source view", async () => {
    const multi = new MultiRepository();
    const view = multi.forSource("missing");
    await expect(multi.listFiles(pattern)).rejects.toThrow(`no repository found for pattern: ${pattern}`);
    await expect(view.readFile("pages/home.md")).rejects.toThrow("no repository found for path: pages/home.md");
    await expect(view.listFiles(pattern)).rejects.toThrow(`no repository found for pattern: ${pattern}`);
  });

  it("streams from the assigned source and routes source-view mutations to the write repository", async () => {
    await withDirectory(async (root) => {
      const reader = new FsRepository(join(root, "reader"));
      const writer = new FsRepository(join(root, "writer"));
      const multi = new MultiRepository(undefined, { pages: reader }, writer);
      const view = multi.forSource("pages");
      const path = "pages/home.md";
      await reader.writeFile(path, "read copy");
      await expect(new Response(await view.openFileStream(path)).text()).resolves.toBe("read copy");
      await view.writeFile(path, "write copy");
      await expect(writer.readFile(path)).resolves.toBe("write copy");
      await view.removeFile(path);
      await expect(writer.exists(path)).resolves.toBe(false);
      await view.writeFile("pages/sub/file.md", "nested");
      await view.removeDir("pages/sub");
      await expect(writer.exists("pages/sub/file.md")).resolves.toBe(false);
      await expect(reader.readFile(path)).resolves.toBe("read copy");
    });
  });

  it("configures the parent and its fallback through a source view", async () => {
    const fallback = new FetchRepository(site);
    const multi = new MultiRepository(fallback);
    const view = multi.forSource("news");
    vi.stubGlobal("fetch", async (url: string) => url === site + indexRoot + "/_index.jsonl"
      ? new Response(indexLine("headline"))
      : new Response(null, { status: 404 }));
    defineStaticQL(config)({ repository: view });
    await expect(view.listFiles(pattern)).resolves.toEqual(["pages/headline.md"]);
    const assigned = new MultiRepository(undefined, { news: fallback });
    defineStaticQL(config)({ repository: assigned });
    await expect(assigned.listFiles(pattern)).resolves.toEqual([]);
    await expect(assigned.forSource("news").listFiles(pattern)).resolves.toEqual(["pages/headline.md"]);
  });

  it("uses the default repository for an index listing even when a source declares that pattern", async () => {
    await withDirectory(async (root) => {
      const fallback = new FsRepository(join(root, "default"));
      const source = new FsRepository(join(root, "source"));
      const indexPath = "index/shared/_index.jsonl";
      await fallback.writeFile(indexPath, "");
      await source.writeFile("index/shared/other.jsonl", "");
      const multi = new MultiRepository(fallback, { indexFiles: source });
      defineStaticQL(config)({ repository: multi.forSource("indexFiles") });
      await expect(multi.listFiles(indexPath)).resolves.toEqual([indexPath]);
      await expect(multi.listFiles("index/shared/other.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

function r2(list: R2Bucket["list"]) {
  return new R2Repository({
    list,
    async get() { return null; },
    async put() { throw new Error("unexpected write"); },
    async delete() { throw new Error("unexpected delete"); },
  });
}

describe("R2Repository", () => {
  it("lists sorted matching keys across pages and keeps unrelated paths out", async () => {
    const list = vi.fn<R2Bucket["list"]>(async ({ cursor } = {}) => cursor === "next"
      ? { objects: [{ key: "p/a.md" }, { key: "p/m.txt" }] }
      : { objects: [{ key: "p/z.md" }, { key: "offsite.md" }], truncated: true, cursor: "next" });
    const repository = r2(list);
    await expect(repository.listFiles("p/*.md")).resolves.toEqual(["p/a.md", "p/z.md"]);
    await expect(repository.listFiles("p/")).resolves.toEqual(["p/a.md", "p/m.txt", "p/z.md"]);
  });

  it("distinguishes dotted parent directories from filenames and sorts exact-key listings", async () => {
    const repository = r2(async () => ({ objects: [
      { key: "p.dir/home.md/z" }, { key: "p.dir/home.md/a" },
      { key: "p.dir/home.mdx" }, { key: "p.dir/home.md" }, { key: "p.dir/" },
    ] }));
    await expect(repository.listFiles("p.dir/ho")).resolves.toEqual([
      "p.dir/home.md", "p.dir/home.md/a", "p.dir/home.md/z", "p.dir/home.mdx",
    ]);
    await expect(repository.listFiles("p.dir/")).resolves.toEqual([
      "p.dir/", "p.dir/home.md", "p.dir/home.md/a", "p.dir/home.md/z", "p.dir/home.mdx",
    ]);
    await expect(repository.listFiles("p.dir/home.md")).resolves.toEqual([
      "p.dir/home.md", "p.dir/home.md/a", "p.dir/home.md/z",
    ]);
  });

  it.each([undefined, "repeat"])("rejects a truncated listing with invalid cursor %s", async (cursor) => {
    const list = vi.fn<R2Bucket["list"]>().mockRejectedValue(new Error("listing continued past invalid cursor"));
    list.mockResolvedValueOnce({ objects: [], truncated: true, cursor });
    if (cursor) list.mockResolvedValueOnce({ objects: [], truncated: true, cursor });
    await expect(r2(list).listFiles("p/")).rejects.toThrow("Invalid R2 listing cursor");
  });

  it("rejects an empty directory after stripping trailing slashes", async () => {
    await expect(r2(async () => ({ objects: [] })).removeDir("///"))
      .rejects.toThrow("R2 directory path must not be empty");
  });
});

it("a new CachedRepository sharing the cache reads current contents after another instance writes", async () => {
  await withDirectory(async (root) => {
    const storage = new FsRepository(root);
    const cache = new InMemoryCacheProvider();
    const path = "entry.txt";
    await storage.writeFile(path, "old");
    const reader = new CachedRepository(storage, cache);
    await expect(reader.readFile(path)).resolves.toBe("old");

    const writer = new CachedRepository(storage, cache);
    await writer.writeFile(path, "new");
    await expect(writer.readFile(path)).resolves.toBe("new");
    const latest = new CachedRepository(storage, cache);
    await expect(latest.readFile(path)).resolves.toBe("new");
    await latest.removeFile(path);
    await expect(latest.exists(path)).resolves.toBe(false);
  });
});

it("lists a literal FsRepository filename and returns no files when a glob is rooted at it", async () => {
  await withDirectory(async (root) => {
    const repository = new FsRepository(root);
    await repository.writeFile("entry.md", "body");
    await expect(repository.listFiles("entry.md")).resolves.toEqual(["entry.md"]);
    await expect(repository.listFiles("entry.md/*.md")).resolves.toEqual([]);
    await expect(repository.removeDir("missing")).resolves.toBeUndefined();
  });
});
