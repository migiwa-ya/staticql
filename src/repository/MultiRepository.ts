import { INDEX_PREFIX } from "../constants.js";
import { StorageRepository } from "./StorageRepository.js";
import { SourceConfigResolver } from "../SourceConfigResolver.js";

/**
 * MultiRepository: Wraps multiple StorageRepository instances to route
 * read operations per source and write operations to a designated repository.
 */
export class MultiRepository implements StorageRepository {
  private defaultRepository?: StorageRepository;
  private sourceRepositories?: Record<string, StorageRepository>;
  private writeRepository: StorageRepository;
  private resolver?: SourceConfigResolver;

  constructor(
    defaultRepository?: StorageRepository,
    sourceRepositories?: Record<string, StorageRepository>,
    writeRepository?: StorageRepository
  ) {
    this.defaultRepository = defaultRepository;
    this.sourceRepositories = sourceRepositories;
    this.writeRepository = writeRepository ?? defaultRepository!;
  }

  setResolver(resolver: SourceConfigResolver): void {
    this.resolver = resolver;
    if (
      this.defaultRepository &&
      typeof this.defaultRepository.setResolver === "function"
    ) {
      this.defaultRepository.setResolver(resolver);
    }
    if (this.sourceRepositories) {
      for (const repo of Object.values(this.sourceRepositories)) {
        if (repo && typeof repo.setResolver === "function") {
          repo.setResolver(resolver);
        }
      }
    }
    if (
      this.writeRepository &&
      typeof this.writeRepository.setResolver === "function"
    ) {
      this.writeRepository.setResolver(resolver);
    }
  }

  private getReadRepositoryForPattern(pattern: string): StorageRepository {
    if (this.resolver && this.sourceRepositories) {
      for (const { name, pattern: sourcePattern } of this.resolver.resolveAll()) {
        if (sourcePattern === pattern) {
          const repo = this.sourceRepositories[name];
          if (repo) {
            return repo;
          }
        }
      }
    }
    if (this.defaultRepository) {
      return this.defaultRepository;
    }
    throw new Error(`MultiRepository: no repository found for pattern: ${pattern}`);
  }

  private getReadRepositoryForPath(path: string): StorageRepository {
    if (!(path.startsWith(INDEX_PREFIX + "/") && path.endsWith(".jsonl")) &&
        this.resolver && this.sourceRepositories) {
      let sourceMatch: StorageRepository | undefined;
      for (const { name, pattern } of this.resolver.resolveAll()) {
        const repo = this.sourceRepositories[name];
        if (!repo) continue;
        if (SourceConfigResolver.patternTest(pattern, path)) return repo;
        if (!sourceMatch && SourceConfigResolver.sourceFilePatternTest(pattern, path)) {
          sourceMatch = repo;
        }
      }
      if (sourceMatch) return sourceMatch;
    }
    if (this.defaultRepository) {
      return this.defaultRepository;
    }
    throw new Error(`MultiRepository: no repository found for path: ${path}`);
  }

  async listFiles(pattern: string): Promise<string[]> {
    const repo = this.getReadRepositoryForPattern(pattern);
    const fallback = this.defaultRepository;
    if (!fallback || repo === fallback) return repo.listFiles(pattern);

    let paths: string[];
    try {
      paths = await repo.listFiles(pattern);
    } catch (error) {
      try {
        paths = await fallback.listFiles(pattern);
      } catch {
        throw error;
      }
      if (paths.length) return paths;
      throw error;
    }
    if (!paths.length) return fallback.listFiles(pattern);
    return paths;
  }

  async readFile(path: string): Promise<string> {
    const repo = this.getReadRepositoryForPath(path);
    return repo.readFile(path);
  }

  async openFileStream(path: string): Promise<ReadableStream> {
    const repo = this.getReadRepositoryForPath(path);
    return repo.openFileStream(path);
  }

  async exists(path: string): Promise<boolean> {
    const repo = this.getReadRepositoryForPath(path);
    return repo.exists(path);
  }

  async writeFile(path: string, data: Uint8Array | string): Promise<void> {
    return this.writeRepository.writeFile(path, data);
  }

  async removeFile(path: string): Promise<void> {
    return this.writeRepository.removeFile(path);
  }

  async removeDir(path: string): Promise<void> {
    return this.writeRepository.removeDir(path);
  }
}