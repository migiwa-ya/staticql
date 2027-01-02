import { SourceConfigResolver as Resolver } from "../SourceConfigResolver.js";
import { parsePrefixDict } from "../utils/normalize.js";
import { joinPath, toI, toP } from "../utils/path.js";
import type { StorageRepository } from "./StorageRepository.js";
import { encodePath } from "./encodePath.js";
import { isNotFoundError, NotFoundError } from "./errors.js";
import { fileReadRoutes } from "./fileReadRoutes.js";

/**
 * FetchRepository: A browser-compatible StorageRepository implementation.
 *
 * This implementation uses `fetch()` to load files under a public directory.
 *
 * ⚠ Write, delete, and full file listing are not supported in browser environments.
 */
export class FetchRepository implements StorageRepository {
  baseUrl: string;
  resolver?: Resolver;
  private readonly sourceViews = new Map<string, StorageRepository>();
  private preferGzip: boolean;

  /**
   * @param baseUrl - Base URL for fetching files.
   * @param options.preferGzip - If true, tries fetching .gz version first and decompresses. Defaults to false.
   */
  constructor(baseUrl: string = "/", options?: { preferGzip?: boolean }) {
    this.baseUrl = baseUrl.replace(/\/+$/, "") + "/";
    this.preferGzip = options?.preferGzip ?? false;
  }

  setResolver(resolver: Resolver) {
    this.resolver = resolver;
  }

  private checkResponse(res: Response, path: string, url: string): void {
    if (res.ok) return;
    if (res.status === 404) throw new NotFoundError(path);
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }

  /**
   * Reads a file from the public directory using fetch.
   *
   * @param path - Relative path from base URL.
   * @returns The file contents as text.
   * @throws If fetch fails or response is not OK.
   */
  async readFile(path: string): Promise<string> {
    const url = this.baseUrl + encodePath(path.replace(/^\/+/, ""));

    if (this.preferGzip) {
      try {
        const gzRes = await fetch(url + ".gz");
        if (gzRes.ok) {
          const ds = new DecompressionStream("gzip");
          const decompressed = gzRes.body!.pipeThrough(ds);
          return await new Response(decompressed).text();
        }
      } catch {
        // Fall through to non-gzip fetch
      }
    }

    const res = await fetch(url);
    this.checkResponse(res, path, url);
    return await res.text();
  }

  /**
   * Checks if a file exists by sending a HEAD request.
   *
   * @param path - Relative path from base URL.
   * @returns True on success; false only for HTTP 404.
   * @throws On other HTTP responses or network failures.
   */
  async exists(path: string): Promise<boolean> {
    const url = this.baseUrl + encodePath(path.replace(/^\/+/, ""));
    const res = await fetch(url, { method: "HEAD" });
    if (res.status === 404) return false;
    this.checkResponse(res, path, url);
    return true;
  }

  forSource(sourceName: string): StorageRepository {
    let view = this.sourceViews.get(sourceName);
    if (!view) {
      view = {
        forSource: this.forSource.bind(this),
        listFiles: (pattern) => this.listSourceFiles(pattern, sourceName),
        readFile: this.readFile.bind(this),
        openFileStream: this.openFileStream.bind(this),
        exists: this.exists.bind(this),
        writeFile: this.writeFile.bind(this),
        removeFile: this.removeFile.bind(this),
        removeDir: this.removeDir.bind(this),
        setResolver: this.setResolver.bind(this),
      };
      fileReadRoutes.set(view, () => this);
      this.sourceViews.set(sourceName, view);
    }
    return view;
  }

  /**
   * Retrieves a list of file paths matching a pattern.
   *
   * This works by:
   * - Inferring the source name from the pattern.
   * - Using the resolved source config to locate the slug index file.
   * - Converting slugs to full paths using the resolver.
   *
   * @param pattern - A glob-style pattern like "herbs/*.md" or "states.yaml".
   * @returns List of matching file paths (relative to base).
   */
  async listFiles(pattern: string): Promise<string[]> {
    return this.listSourceFiles(pattern);
  }

  private async listSourceFiles(pattern: string, sourceName?: string): Promise<string[]> {
    const allRSCs = this.resolver?.resolveAll() ?? [];
    const rsc = allRSCs.find((r) => r.name === sourceName && pattern === r.pattern)
      ?? allRSCs.find((r) => pattern === r.pattern)
      ?? allRSCs.find((r) => pattern.startsWith(r.pattern));
    if (!rsc) return [];

    const indexDir = `index/${rsc.name}.slug`;
    const prefixIndexLines = await this.readAllIndexesRemote(indexDir);
    const slugs = prefixIndexLines.map((line) => line.v).filter(Boolean);

    let paths: string[];
    if (pattern.includes("*")) {
      paths = Resolver.getSourcePathsBySlugs(pattern, slugs);
    } else {
      paths = slugs.map((slug) => rsc.pattern.replace("*", slug));
    }

    return [...new Set(paths)];
  }

  /**
   * Not supported in browser.
   */
  async writeFile(path: string, data: Uint8Array | string): Promise<void> {
    throw new Error("writeFile is not supported in browser environment");
  }

  /**
   * Not supported in browser.
   */
  async removeFile(path: string): Promise<void> {
    throw new Error("removeFile is not supported in browser environment");
  }

  /**
   * Not supported in browser.
   */
  async removeDir(path: string): Promise<void> {
    throw new Error("removeFile is not supported in browser environment");
  }

  /**
   * Internal helper to fetch a JSON index file (typically a list of slugs).
   *
   * @param indexPath - Relative or absolute path to index file.
   * @returns Parsed slug list.
   * @throws If the fetch fails or the response is not OK.
   */
  private async fetchIndexFile(indexPath: string): Promise<string[]> {
    const url = this.baseUrl + encodePath(indexPath.replace(/^\/+/, ""));

    const res = await fetch(url);
    this.checkResponse(res, indexPath, url);
    return await res.json();
  }

  /**
   * Opens a file as a ReadableStream.
   *
   * @param path - Relative path to the file (from the repository base directory)
   * @returns Promise that resolves to a ReadableStream for the file contents
   */
  async openFileStream(path: string): Promise<ReadableStream> {
    const url = this.baseUrl + encodePath(path.replace(/^\/+/, ""));
    if (this.preferGzip) {
      try {
        const gzRes = await fetch(url + ".gz");
        if (gzRes.ok) {
          const ds = new DecompressionStream("gzip");
          return gzRes.body!.pipeThrough(ds);
        }
      } catch {
        // Fall through to non-gzip fetch
      }
    }

    const res = await fetch(url);
    this.checkResponse(res, path, url);
    return res.body!;
  }

  /**
   * Remote (fetch-based) version of recursive prefix index traversal.
   */
  private async readAllIndexesRemote(dir: string): Promise<any[]> {
    const results = [];

    const indexPath = toI(dir);
    const indexUrl = this.baseUrl + encodePath(indexPath);
    const indexRes = await fetch(indexUrl);
    let indexExists = true;
    try {
      this.checkResponse(indexRes, indexPath, indexUrl);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      indexExists = false;
    }
    if (indexExists) {
      const indexData = await indexRes.text();
      const flattened = this.flatPrefixIndexLine(
        indexData
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      );
      results.push(...flattened);
    }

    const prefixesPath = toP(dir);
    const prefixesUrl = this.baseUrl + encodePath(prefixesPath);
    const prefixesRes = await fetch(prefixesUrl);
    let prefixesExist = true;
    try {
      this.checkResponse(prefixesRes, prefixesPath, prefixesUrl);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      prefixesExist = false;
    }
    if (prefixesExist) {
      const prefixesData = await prefixesRes.text();
      const prefixes = parsePrefixDict(prefixesData);
      for (const prefix of prefixes) {
        const subdir = joinPath(dir, prefix);
        const subResults = await this.readAllIndexesRemote(subdir);
        results.push(...subResults);
      }
    }

    return results;
  }

  private flatPrefixIndexLine(unflattened: any[]) {
    const seen = new Set<string>();
    const flattened = [];

    for (const item of unflattened) {
      for (const [key, value] of Object.entries(item.ref)) {
        if (!seen.has(key)) {
          seen.add(key);
          flattened.push({
            v: item.v,
            vs: item.vs,
            ref: { [key]: value },
          });
        }
      }
    }
    return flattened;
  }
}
