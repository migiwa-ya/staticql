import { Validator } from "./validator/Validator.js";
import { parseByType } from "./parser/index.js";
import type { StorageRepository } from "./repository/StorageRepository.js";
import {
  ResolvedSourceConfig as RSC,
  SourceConfigResolver as Resolver,
  SourceRecord,
} from "./SourceConfigResolver.js";
import type { LoggerProvider } from "./logger/LoggerProvider.js";
import { InMemoryCacheProvider } from "./cache/InMemoryCacheProvider.js";

/**
 * Responsible for loading and validating content from static sources.
 */
export class SourceLoader<T extends SourceRecord> {
  private warnedArraySources = new Set<string>();
  private cache: InMemoryCacheProvider;

  constructor(
    private repository: StorageRepository,
    private resolver: Resolver,
    private validator: Validator,
    private logger?: LoggerProvider
  ) {
    this.cache = new InMemoryCacheProvider();
  }

  async clearCache(): Promise<void> {
    await this.cache.clear();
    this.warnedArraySources.clear();
  }

  /**
   * Loads all records for a given source name.
   *
   * @param sourceName - The name of the source defined in config.
   * @returns An array of validated records.
   */
  async loadBySourceName(sourceName: string): Promise<T[]> {
    const rsc = this.resolver.resolveOne(sourceName);
    const files = await this.readSourceFiles(rsc);
    return this.collectSourceRecords(rsc, files);
  }

  async loadArraySourceForUpdate(rsc: RSC): Promise<T[] | undefined> {
    if (!rsc.pattern.includes("*") || (rsc.type !== "json" && rsc.type !== "yaml")) return;
    const files = await this.readSourceFiles(rsc, true);
    if (files.some(({ parsed }) => Array.isArray(parsed))) {
      return this.collectSourceRecords(rsc, files, false);
    }
  }

  private async readSourceFiles(rsc: RSC, optionalListing = false) {
    const repository = this.repository.forSource?.(rsc.name) ?? this.repository;
    let paths: string[];
    try {
      paths = await repository.listFiles(rsc.pattern);
    } catch (error) {
      if (optionalListing) return [];
      throw error;
    }
    const files = [];
    for (const path of paths) files.push({ path, parsed: await this.readSourceFile(path, rsc) });
    return files;
  }

  private collectSourceRecords(
    rsc: RSC,
    files: Awaited<ReturnType<SourceLoader<T>["readSourceFiles"]>>,
    validateSkippedArrays = true
  ): T[] {
    const skipArrays = rsc.pattern.includes("*") && !Array.isArray(files[0]?.parsed);
    return files.flatMap(({ path, parsed }) => {
      if (skipArrays && Array.isArray(parsed)) {
        if (validateSkippedArrays) this.validateSourceFile(parsed, path, rsc);
        if (!this.warnedArraySources.has(rsc.name)) {
          this.logger?.warn?.(`[SourceLoader] Skipping array files in source "${rsc.name}": first file is a single record`);
          this.warnedArraySources.add(rsc.name);
        }
        return [];
      }
      const records = this.validateSourceFile(parsed, path, rsc);
      return Array.isArray(records) ? records : [records];
    });
  }

  /**
   * Loads and validates content from a specific file path.
   *
   * @param filePath - The path to the file.
   * @param rsc - The resolved source configuration.
   * @returns Parsed and validated content.
   */
  async load(filePath: string, rsc: RSC) {
    return this.validateSourceFile(await this.readSourceFile(filePath, rsc), filePath, rsc);
  }

  private async readSourceFile(filePath: string, rsc: RSC) {
    let rawContent: string;

    try {
      const repository = this.repository.forSource?.(rsc.name) ?? this.repository;
      rawContent = await repository.readFile(filePath);
    } catch {
      throw new Error(`Target Source [${filePath}] is not found.`);
    }

    return parseByType(rsc.type, { rawContent });
  }

  private validateSourceFile(parsed: any, filePath: string, rsc: RSC) {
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
  async loadBySlug(sourceName: string, slug: string, includeFileRaw = true): Promise<T> {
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
        return { ...found, slug, ...(includeFileRaw ? { raw } : {}) } as T;
      } else {
        this.validator.validate(parsed, rsc.schema, rsc.name);
        return { ...parsed, ...(includeFileRaw ? { raw } : {}) };
      }
    } catch (err) {
      throw new Error(`Failed to loadBySlug: ${filePath} — ${err}`, { cause: err });
    }
  }

  /**
   * Loads and validates multiple records by slugs for the given source.
   *
   * @param sourceName - The name of the source.
   * @param slugs - Array of slug identifiers.
   * @returns An array of matched and validated records.
   */
  async loadBySlugs(sourceName: string, slugs: string[], includeFileRaw = true): Promise<T[]> {
    const unique = [...new Set(slugs)];

    return Promise.all(unique.map((slug) => this.loadBySlug(sourceName, slug, includeFileRaw)));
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
