import { Validator } from "./validator/Validator.js";
import { parseByType } from "./parser/index.js";
import type { StorageRepository } from "./repository/StorageRepository.js";
import {
  ResolvedSourceConfig as RSC,
  SourceConfigResolver as Resolver,
  SourceRecord,
} from "./SourceConfigResolver.js";
import { InMemoryCacheProvider } from "./cache/InMemoryCacheProvider.js";

/**
 * Responsible for loading and validating content from static sources.
 */
export class SourceLoader<T extends SourceRecord> {
  private cache: InMemoryCacheProvider;

  constructor(
    private repository: StorageRepository,
    private resolver: Resolver,
    private validator: Validator
  ) {
    this.cache = new InMemoryCacheProvider();
  }

  async clearCache(): Promise<void> {
    await this.cache.clear();
  }

  /**
   * Loads all records for a given source name.
   *
   * @param sourceName - The name of the source defined in config.
   * @returns An array of validated records.
   */
  async loadBySourceName(sourceName: string): Promise<T[]> {
    const rsc = this.resolver.resolveOne(sourceName);
    const repository = this.repository.forSource?.(sourceName) ?? this.repository;
    const filePaths = await repository.listFiles(rsc.pattern);
    const data: any[] = [];

    for (const filePath of filePaths) {
      data.push(await this.load(filePath, rsc));
    }

    return data.flat();
  }

  /**
   * Loads and validates content from a specific file path.
   *
   * @param filePath - The path to the file.
   * @param rsc - The resolved source configuration.
   * @returns Parsed and validated content.
   */
  async load(filePath: string, rsc: RSC) {
    let rawContent: string;

    try {
      const repository = this.repository.forSource?.(rsc.name) ?? this.repository;
      rawContent = await repository.readFile(filePath);
    } catch {
      throw new Error(`Target Source [${filePath}] is not found.`);
    }

    const parsed = await parseByType(rsc.type, { rawContent });
    let validated = [];

    if (Array.isArray(parsed)) {
      parsed.map((p) => this.validator.validate(p, rsc.schema, rsc.name));
      validated = parsed.flat().map((record) =>
        typeof record?.slug === "number" ? { ...record, slug: String(record.slug) } : record
      );
    } else {
      parsed.slug = Resolver.getSlugFromPath(rsc.pattern, filePath);
      this.validator.validate(parsed, rsc.schema, rsc.name);
      validated = parsed;
    }

    return validated;
  }

  /**
   * Loads and validates a single record by source name and slug.
   * If the file contains an array of records, the one matching the slug is returned.
   *
   * @param sourceName - The name of the source defined in config.
   * @param slug - The unique slug identifier.
   * @returns The matching validated record.
   * @throws If the source or slug is not found or fails validation.
   */
  async loadBySlug(sourceName: string, slug: string): Promise<T> {
    const rsc = this.resolver.resolveOne(sourceName);
    if (!rsc) throw new Error(`Unknown source: ${sourceName}`);

    let filePath: string;

    if (rsc.pattern.includes("*")) {
      filePath = Resolver.getSourcePathsBySlugs(rsc.pattern, [slug])[0];
    } else {
      filePath = rsc.pattern;
    }

    try {
      const { parsed, raw } = await this.parseFile(filePath, rsc);

      if (Array.isArray(parsed)) {
        const found = parsed.find((item) => item && (item.slug === slug ||
          (typeof item.slug === "number" && String(item.slug) === slug)));
        if (!found)
          throw new Error(`Slug '${slug}' not found in file: ${filePath}`);
        this.validator.validate(found, rsc.schema, rsc.name);
        if (typeof found.slug === "number") return { ...found, slug, raw } as T;
        found.raw = raw;
        return found as T;
      } else {
        this.validator.validate(parsed, rsc.schema, rsc.name);
        if (typeof parsed.slug === "number") return { ...parsed, slug: String(parsed.slug), raw };
        parsed.raw = raw;
        return parsed as T;
      }
    } catch (err) {
      throw new Error(`Failed to loadBySlug: ${filePath} — ${err}`);
    }
  }

  /**
   * Loads and validates multiple records by slugs for the given source.
   *
   * @param sourceName - The name of the source.
   * @param slugs - Array of slug identifiers.
   * @returns An array of matched and validated records.
   */
  async loadBySlugs(sourceName: string, slugs: string[]): Promise<T[]> {
    const unique = [...new Set(slugs)];

    return Promise.all(unique.map((slug) => this.loadBySlug(sourceName, slug)));
  }

  /**
   * Parses a file and derives the slug for a single record from its source path.
   * Checks slug consistency for wildcard patterns. For single-file patterns,
   * sets the slug from the file name, overriding any slug in the record.
   *
   * @param filePath - Logical file path.
   * @param rsc - The resolved source configuration.
   * @returns Parsed content and raw data.
   * @throws If the slug is inconsistent or the source type is unsupported.
   */
  private async parseFile(
    filePath: string,
    rsc: RSC
  ): Promise<{ parsed: T; raw: string }> {
    const cacheKey = JSON.stringify([rsc.name, filePath]);
    const cached = await this.cache.get<{ parsed: T; raw: string }>(cacheKey);
    if (cached) return cached;

    const repository = this.repository.forSource?.(rsc.name) ?? this.repository;
    const raw = await repository.readFile(filePath);
    const parsed = await parseByType(rsc.type, { rawContent: raw });

    if (!Array.isArray(parsed) && typeof parsed === "object" && parsed !== null) {
      const slugFromPath = Resolver.getSlugFromPath(rsc.pattern, filePath);
      if (rsc.pattern.includes("*") && parsed.slug && !slugFromPath.includes(String(parsed.slug))) {
        throw new Error(
          `Slug mismatch: expected "${slugFromPath}", got "${parsed.slug}" in ${filePath}`
        );
      }
      parsed.slug = slugFromPath;
    }

    await this.cache.set(cacheKey, { parsed, raw });

    return { parsed, raw };
  }
}
