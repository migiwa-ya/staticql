import { INDEX_PREFIX } from "../constants.js";
import { StorageRepository } from "./StorageRepository.js";
import { SourceConfigResolver } from "../SourceConfigResolver.js";
import { fileReadRoutes } from "./fileReadRoutes.js";

function isIndexPath(path: string): boolean {
  return path.startsWith(INDEX_PREFIX + "/") && (path.endsWith(".jsonl") || path.endsWith(".jsonl.gz"));
}

/**
 * MultiRepository: Wraps multiple StorageRepository instances to route
 * read operations per source and write operations to a designated repository.
 */
export class MultiRepository implements StorageRepository {
  private defaultRepository?: StorageRepository;
  private sourceRepositories?: Record<string, StorageRepository>;
  private writeRepository: StorageRepository;
  private sourceViews = new Map<StorageRepository | undefined, Map<StorageRepository | undefined, StorageRepository>>();
  private resolver?: SourceConfigResolver;

  constructor(
    defaultRepository?: StorageRepository,
    sourceRepositories?: Record<string, StorageRepository>,
    writeRepository?: StorageRepository
  ) {
    this.defaultRepository = defaultRepository;
    this.sourceRepositories = sourceRepositories;
    this.writeRepository = writeRepository ?? defaultRepository!;
    fileReadRoutes.set(this, (path) => this.findReadRepositoryForPath(path));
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
    if (!isIndexPath(pattern) && this.resolver && this.sourceRepositories) {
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

  private findReadRepositoryForPath(path: string): StorageRepository | undefined {
    if (!isIndexPath(path) && this.resolver && this.sourceRepositories) {
      const sources = this.resolver.resolveAll();
      const match = sources.find(({ pattern }) => SourceConfigResolver.patternTest(pattern, path))
        ?? sources.find(({ pattern }) => SourceConfigResolver.sourceFilePatternTest(pattern, path));
      const repo = match && Object.hasOwn(this.sourceRepositories, match.name)
        ? this.sourceRepositories[match.name] : undefined;
      if (repo) return repo;
    }
    return this.defaultRepository;
  }

  private getReadRepositoryForPath(path: string): StorageRepository {
    const repo = this.findReadRepositoryForPath(path);
    if (repo) return repo;
    throw new Error(`MultiRepository: no repository found for path: ${path}`);
  }

  forSource(sourceName: string): StorageRepository {
    const dedicated = this.sourceRepositories && Object.hasOwn(this.sourceRepositories, sourceName)
      ? this.sourceRepositories[sourceName] : undefined;
    const fallback = this.defaultRepository?.forSource?.(sourceName) ?? this.defaultRepository;
    const selected = dedicated?.forSource?.(sourceName) ?? dedicated ?? fallback;
    let views = this.sourceViews.get(selected);
    if (!views) this.sourceViews.set(selected, views = new Map());
    let view = views.get(fallback);
    if (!view) {
      const readFrom = (path: string) => {
        const repo = isIndexPath(path) ? this.getReadRepositoryForPath(path) : selected;
        if (!repo) throw new Error(`MultiRepository: no repository found for path: ${path}`);
        return repo;
      };
      view = {
        readFile: async (path) => readFrom(path).readFile(path),
        openFileStream: async (path) => readFrom(path).openFileStream(path),
        exists: async (path) => readFrom(path).exists(path),
        listFiles: async (pattern) => {
          const repo = isIndexPath(pattern) ? this.defaultRepository : selected;
          if (!repo) throw new Error(`MultiRepository: no repository found for pattern: ${pattern}`);
          return this.listWithFallback(repo, pattern, isIndexPath(pattern) ? undefined : fallback);
        },
        writeFile: (path, data) => this.writeFile(path, data),
        removeFile: (path) => this.removeFile(path),
        removeDir: (path) => this.removeDir(path),
        setResolver: (resolver) => this.setResolver(resolver),
      };
      fileReadRoutes.set(view, (path) => isIndexPath(path) ? this : selected);
      views.set(fallback, view);
    }
    return view;
  }

  async listFiles(pattern: string): Promise<string[]> {
    const repo = this.getReadRepositoryForPattern(pattern);
    return this.listWithFallback(repo, pattern, this.defaultRepository);
  }

  private async listWithFallback(
    repo: StorageRepository,
    pattern: string,
    fallback?: StorageRepository
  ): Promise<string[]> {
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
    if (paths.length) return paths;

    const candidates = await fallback.listFiles(pattern);
    const present = await Promise.all(candidates.map(async (path) => {
      try {
        return await repo.exists(path);
      } catch {
        return true;
      }
    }));
    return candidates.filter((_, index) => present[index]);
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
