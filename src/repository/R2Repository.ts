import { StorageRepository } from "./StorageRepository.js";
import { SourceConfigResolver as Resolver } from "../SourceConfigResolver.js";
import { NotFoundError } from "./errors.js";

/**
 * R2-compatible bucket interface (Cloudflare Workers binding).
 */
export interface R2Bucket {
  put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<R2Objects>;
}

/**
 * Represents an object retrieved from R2.
 */
export interface R2ObjectBody {
  body: ReadableStream;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * Represents the result of listing objects in an R2 bucket.
 */
export interface R2Objects {
  objects: { key: string }[];
  truncated?: boolean;
  cursor?: string;
}

/**
 * R2Repository: A StorageRepository implementation for Cloudflare R2.
 */
export class R2Repository implements StorageRepository {
  constructor(private bucket: R2Bucket, private prefix?: string) {}

  /**
   * Adds a namespace prefix to keys (if specified).
   */
  private buildKey(key: string): string {
    return this.prefix ? `${this.prefix}/${key}` : key;
  }

  /**
   * Lists file paths in the R2 bucket under a given prefix.
   *
   * @param prefix - Path prefix or glob (e.g. "content/*.md").
   * @returns Sorted paths relative to the repository prefix.
   */
  async listFiles(prefix: string): Promise<string[]> {
    const wildcard = prefix.indexOf("*");
    const keyPrefix = wildcard === -1 ? prefix : prefix.slice(0, wildcard);
    const namespaceLength = this.buildKey("").length;
    const keys = await this.listKeys(this.buildKey(keyPrefix));
    const paths = keys.map((key) => key.slice(namespaceLength));
    if (wildcard !== -1) {
      return paths.filter((path) => Resolver.sourceFilePatternTest(prefix, path)).sort();
    }
    const hasExtension = /[^/]+\.[^/.]+$/.test(prefix);
    if (!prefix || (!hasExtension && !paths.includes(prefix))) return paths.sort();
    const directory = prefix.endsWith("/") ? prefix : prefix + "/";
    return paths.filter((path) => path === prefix || path.startsWith(directory)).sort();
  }

  private async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
      for (const { key } of page.objects) {
        if (key.startsWith(prefix)) keys.push(key);
      }
      if (!page.truncated) return keys;
      if (!page.cursor || page.cursor === cursor) throw new Error("Invalid R2 listing cursor");
      cursor = page.cursor;
    }
  }

  /**
   * Reads the content of a file from R2.
   *
   * @param path - Key within the bucket.
   * @returns File content as string; empty string if not found, retained for
   * source-loading compatibility (an exception to StorageRepository.readFile).
   */
  async readFile(path: string): Promise<string> {
    const fullKey = this.buildKey(path);
    const object = await this.bucket.get(fullKey);
    if (!object) return "";
    return await object.text();
  }

  /**
   * Opens a file as a ReadableStream from Cloudflare R2.
   *
   * @param path - Key within the bucket.
   * @returns ReadableStream of the file contents.
   * @throws NotFoundError if get returns null; other failures propagate.
   */
  async openFileStream(path: string): Promise<ReadableStream> {
    const fullKey = this.buildKey(path);
    const object = await this.bucket.get(fullKey);
    if (object === null) throw new NotFoundError(fullKey);
    if (!object.body) throw new Error(`R2 object has no body: ${fullKey}`);
    return object.body;
  }

  /**
   * Writes data to the R2 bucket.
   *
   * @param path - Key to write.
   * @param data - Content to write.
   */
  async writeFile(path: string, data: string): Promise<void> {
    const fullKey = this.buildKey(path);
    await this.bucket.put(fullKey, data);
  }

  /**
   * Checks if the specified file exists in the R2 bucket.
   *
   * @param path - Key to check.
   * @returns `true` if it exists, `false` otherwise.
   */
  async exists(path: string): Promise<boolean> {
    const object = await this.bucket.get(this.buildKey(path));
    return object !== null;
  }

  /**
   * Deletes the specified file from the R2 bucket.
   *
   * @param path - Key to delete.
   */
  async removeFile(path: string): Promise<void> {
    const fullKey = this.buildKey(path);
    await this.bucket.delete(fullKey);
  }

  /**
   * Deletes all keys beneath the specified directory.
   */
  async removeDir(path: string): Promise<void> {
    const directory = path.replace(/\/+$/, "");
    if (!directory) throw new Error("R2 directory path must not be empty");

    // Finish listing before deleting so pagination cannot skip removed keys.
    const keys = await this.listKeys(this.buildKey(directory + "/"));
    for (const key of keys) await this.bucket.delete(key);
  }
}
