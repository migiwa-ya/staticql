import { resolveField } from "./utils/field.js";
import {
  resolveDirectRelation,
  resolveThroughRelation,
  buildForeignKeyMap,
} from "./utils/relationResolver.js";
import {
  ResolvedSourceConfig as RSC,
  SourceConfigResolver as Resolver,
} from "./SourceConfigResolver.js";
import {
  SourceRecord,
  DiffEntry,
  DirectRelationMap,
  ThroughRelationMap,
} from "./types.js";
import { StorageRepository } from "./repository/StorageRepository.js";
import { isNotFoundError } from "./repository/errors.js";
import { SourceLoader } from "./SourceLoader";
import { LoggerProvider } from "./logger/LoggerProvider";
import { joinPath, toI, toP, toParent } from "./utils/path.js";
import { mapSetToObject, parsePrefixDict } from "./utils/normalize.js";
import { PrefixIndexLine } from "./utils/typs.js";
import { IIndexReader } from "./IIndexReader.js";
import {
  getPrefixIndexPath,
  isThroughRelation,
  compareIndexLines,
  compareOrdinal,
} from "./constants.js";

// Re-export types for backward compatibility
export type { DiffEntry, DirectRelationMap, ThroughRelationMap } from "./types.js";

type EntryGroup = Map<
  string,
  Map<"A" | "D", Set<{ slug: string }>>
>;

// Record<sourceName, {["foreignMap" | "targetMap"]: Map<value, SourceRecord[]>
type RelationMaps = Record<string, DirectRelationMap | ThroughRelationMap>;

type IncrementalDirectView = DirectRelationMap & { targets: SourceRecord[] };
type IncrementalThroughView = ThroughRelationMap & {
  throughRecords: SourceRecord[];
  toRecords: SourceRecord[];
};
type IncrementalView = IncrementalDirectView | IncrementalThroughView;
type IncrementalRelationData = Map<
  string,
  Map<string, { A: IncrementalView; D: IncrementalView }>
>;

const PSEUDO_FIELDS = Symbol("pseudoFields");

class IndexValueTerminal {
  constructor(readonly values: string[]) {}
}

function resolveIndexValues(
  record: SourceRecord,
  field: string,
  relations: RSC["relations"]
): string[] {
  const segments = field.split(".");
  const normalize = (value: unknown): string[] =>
    (Array.isArray(value) ? value.flat(Infinity) : [value])
      .filter((item) => item !== undefined && item !== null)
      .map((item) => String(item));
  let values: any[] = [record];

  for (let offset = 0; offset < segments.length; offset++) {
    const remainingPath = segments.slice(offset).join(".");
    const preparePseudo = (node: any): any => {
      if (node instanceof IndexValueTerminal || node == null || typeof node !== "object") {
        return node;
      }
      const pseudoFields = (node as SourceRecord & {
        [PSEUDO_FIELDS]?: Record<string, unknown>;
      })[PSEUDO_FIELDS];
      const isRootRelation = node === record && offset === 0 &&
        Object.prototype.hasOwnProperty.call(relations ?? {}, segments[0]);
      if (
        !pseudoFields || isRootRelation ||
        resolveField(node, remainingPath).length > 0 ||
        !Object.prototype.hasOwnProperty.call(pseudoFields, remainingPath)
      ) return node;
      return new IndexValueTerminal(normalize(pseudoFields[remainingPath]));
    };

    values = values.map((value) => {
      if (value instanceof IndexValueTerminal) return value;
      return Array.isArray(value)
        ? value.map((item) => preparePseudo(item))
        : preparePseudo(value);
    });

    const segment = segments[offset];
    values = values.map((value) => {
      if (value instanceof IndexValueTerminal) return value;
      return Array.isArray(value)
        ? value.map((item) => item instanceof IndexValueTerminal ? item : item?.[segment])
        : value?.[segment];
    }).flat().filter((value) => value instanceof IndexValueTerminal || (value !== undefined && value !== null));
  }

  return values.flat(Infinity).flatMap((value) =>
    value instanceof IndexValueTerminal
      ? value.values
      : value === undefined || value === null ? [] : [String(value)]
  );
}

/**
 * IndexBuilder: handles full and incremental index building.
 */
export class IndexBuilder {
  private customIndexers: Record<
    string,
    (value: any, record?: SourceRecord) => any
  > = {};

  constructor(
    private readonly sourceLoader: SourceLoader<SourceRecord>,
    private readonly repository: StorageRepository,
    private readonly resolver: Resolver,
    private readonly logger: LoggerProvider,
    private readonly reader: IIndexReader,
    customIndexers?: Record<string, (value: any, record?: SourceRecord) => any>
  ) {
    if (customIndexers) {
      this.customIndexers = customIndexers;
    }
  }

  /**
   * Saves indexes and slug lists for all sources.
   *
   * @throws Error if writing to storage fails.
   */
  async save(): Promise<void> {
    for (const rsc of this.resolver.resolveAll()) {
      if (!rsc.indexes) continue;

      const records = await this.buildRecords(rsc);

      const fields = records.map(({ record, original }) => this.extractIndexField(record, original, rsc));
      const prefixes = this.getPrefixIndexPathByResolvedRecords(fields, rsc);

      const entries = this.createIndexLines(fields, prefixes, rsc);

      // Create Prefix Indexes (parallel writes)
      const indexWrites: Promise<void>[] = [];
      for await (const [path, contents] of Array.from(entries)) {
        for (const [_, contentEntries] of contents) {
          const raw = contentEntries
            .sort(compareIndexLines)
            .map((c) => JSON.stringify(c))
            .join("\n");

          indexWrites.push(this.repository.writeFile(path, raw));
        }
      }

      // Create dictionary of Prefix Indexes (parallel writes)
      const prefixWrites: Promise<void>[] = [];
      for await (const [path, value] of this.collectPrefixDirs(prefixes, rsc)) {
        const raw = [...value].join("\n");

        prefixWrites.push(this.repository.writeFile(path, raw));
      }

      await Promise.all([...indexWrites, ...prefixWrites]);
    }
  }

  /**
   * Incrementally updates affected indexes based on diff entries.
   *
   * @param diffEntries - List of file change entries.
   */
  async updateIndexesForFiles(diffEntries: DiffEntry[]): Promise<string[]> {
    const entries = diffEntries.map((entry) => ({ ...entry, slug: String(entry.slug) }));
    const replacements = new Map<string, { deleted?: DiffEntry; current?: DiffEntry }>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.source, entry.slug]);
      const pair = replacements.get(key) ?? {};
      if (entry.status === "D") pair.deleted = entry;
      else pair.current = entry;
      replacements.set(key, pair);
    }
    let originalEntries = entries.flatMap((entry): DiffEntry[] => {
      const { deleted, current } = replacements.get(JSON.stringify([entry.source, entry.slug]))!;
      if (!deleted || !current) return [entry];
      if (entry !== current) return [];
      const oldFields = deleted.fields ?? current.oldFields;
      return [{ ...current, status: "M", ...(oldFields === undefined ? {} : { oldFields }) }];
    });
    const allSourceConfigs = this.resolver.resolveAll();
    const affectedSlugs = new Map<string, Set<string>>();
    const throughRecordsBySource = new Map<string, Promise<SourceRecord[]>>();
    const sourceSlugsByName = new Map<string, Promise<Set<string>>>();
    const uniqueValues = (values: unknown[]): string[] =>
      [...new Set(
        values.flat(Infinity).filter((value) => value != null).map(String)
      )];
    const previousFiles = new Map<string, Promise<Map<string, PrefixIndexLine[]>>>();
    const previousRows = (path: string) => {
      if (!previousFiles.has(path)) {
        previousFiles.set(path, (async () => {
          const rows = new Map<string, PrefixIndexLine[]>();
          for await (const line of this.reader.readIndexFileLines(path, false)) {
            for (const [slug, ref] of Object.entries(line.ref)) {
              if (!rows.has(slug)) rows.set(slug, []);
              rows.get(slug)!.push({ ...line, ref: { [slug]: ref } });
            }
          }
          return rows;
        })());
      }
      return previousFiles.get(path)!;
    };
    const slugIndexPath = (rsc: RSC, slug: string) => {
      const index = rsc.indexes?.slug;
      return index && toI(index.dir, getPrefixIndexPath(slug, index.depth));
    };
    const previousRef = async (rsc: RSC, slug: string) => {
      const path = slugIndexPath(rsc, slug);
      if (!path) return undefined;
      return (await previousRows(path)).get(slug)?.find((line) => line.v === slug)?.ref[slug];
    };
    const previousFieldRows = async (rsc: RSC, slug: string, field: string) => {
      const index = rsc.indexes?.[field];
      const ref = await previousRef(rsc, slug);
      if (!index || !Object.hasOwn(ref ?? {}, field)) return [];
      return (await Promise.all(ref![field].map(async (prefix) =>
        (await previousRows(toI(index.dir, prefix))).get(slug) ?? []
      ))).flat();
    };
    const arraySourceRecords = new Map<string, Map<string, SourceRecord>>();
    for (const source of new Set(originalEntries.map((entry) => entry.source))) {
      const rsc = this.resolver.resolveOne(source);
      if (!rsc.pattern.includes("*") || (rsc.type !== "json" && rsc.type !== "yaml")) continue;
      const entries = originalEntries.filter((entry) => entry.source === source);
      const slugs = [...new Set(entries.filter((entry) => entry.status !== "D").map((entry) => entry.slug))];
      if (!slugs.length) continue;
      const repository = this.repository.forSource?.(source) ?? this.repository;
      let hasMissingPath = false;
      for (const path of Resolver.getSourcePathsBySlugs(rsc.pattern, slugs)) {
        try {
          if (!await repository.exists(path)) {
            hasMissingPath = true;
            break;
          }
        } catch {
          // Let the normal record load handle an inconclusive existence check.
        }
      }
      if (!hasMissingPath) continue;
      const rows = await this.sourceLoader.loadArraySourceForUpdate(rsc);
      if (!rows || !rsc.indexes?.slug) continue;
      const current = new Map(rows.map((row) => [row.slug, row]));
      arraySourceRecords.set(source, current);

      // Changing the first file can change visibility of otherwise unchanged arrays.
      const previous = new Set<string>();
      for await (const line of this.reader.readForwardPrefixIndexLines(rsc.indexes.slug.dir, Infinity)) {
        for (const slug of Object.keys(line.ref)) previous.add(slug);
      }
      originalEntries = originalEntries.filter((entry) => entry.source !== source);
      const explicit = new Set(entries.map((entry) => entry.slug));
      for (const entry of entries) {
        if (current.has(entry.slug)) {
          if (entry.status !== "D") {
            originalEntries.push(entry);
          } else {
            originalEntries.push({
              source, slug: entry.slug, status: "M",
              ...(entry.fields === undefined ? {} : { oldFields: entry.fields }),
            });
          }
        } else if (previous.has(entry.slug)) {
          originalEntries.push({ ...entry, status: "D", fields: entry.status === "M" ? entry.oldFields : entry.fields });
        }
      }
      for (const slug of current.keys()) {
        if (!previous.has(slug) && !explicit.has(slug)) originalEntries.push({ source, slug, status: "A" });
      }
      for (const slug of previous) {
        if (!current.has(slug) && !explicit.has(slug)) originalEntries.push({ source, slug, status: "D" });
      }
    }
    const currentRecords = new Map<string, Map<string, Promise<SourceRecord | undefined>>>();
    const loadCurrent = async (source: string, slugs: string[]) => {
      const arrayRecords = arraySourceRecords.get(source);
      if (arrayRecords) return [...new Set(slugs)].flatMap((slug) => {
        const record = arrayRecords.get(slug);
        return record ? [record] : [];
      });
      if (!currentRecords.has(source)) currentRecords.set(source, new Map());
      const records = currentRecords.get(source)!;
      const missing = [...new Set(slugs)].filter((slug) => !records.has(slug));
      if (missing.length) {
        const loaded = this.sourceLoader.loadBySlugs(source, missing, false).then((rows) =>
          new Map(rows.map((record) => [record.slug, record]))
        );
        for (const slug of missing) records.set(slug, loaded.then((rows) => rows.get(slug)));
      }
      return Promise.all(slugs.map((slug) => records.get(slug)!)).then((rows) =>
        rows.filter((row): row is SourceRecord => row !== undefined)
      );
    };
    const entryValues = async (entry: DiffEntry, field: string): Promise<string[]> => {
      if (field === "slug") return [entry.slug];
      const previous = await previousFieldRows(this.resolver.resolveOne(entry.source), entry.slug, field);
      const oldValue = entry.status === "D" ? entry.fields?.[field] : entry.oldFields?.[field];
      const values = [oldValue, previous.map((line) => line.v)];
      if (entry.status !== "D") {
        const [current] = await loadCurrent(entry.source, [entry.slug]);
        values.push(current ? resolveField(current, field) : entry.fields?.[field]);
      }
      return uniqueValues(values);
    };
    const addAffectedSlugs = (source: string, slugs: string[]) => {
      if (!affectedSlugs.has(source)) affectedSlugs.set(source, new Set());
      for (const slug of slugs) affectedSlugs.get(source)!.add(slug);
    };
    const findReferencingSlugs = async (
      source: string,
      localKey: string,
      keys: string[]
    ): Promise<string[]> => {
      if (localKey === "slug") {
        if (!sourceSlugsByName.has(source)) {
          sourceSlugsByName.set(
            source,
            this.sourceLoader.loadBySourceName(source).then(
              (records) => new Set(records.map((record) => record.slug))
            )
          );
        }
        const currentSlugs = await sourceSlugsByName.get(source)!;
        return keys.filter((slug) => currentSlugs.has(slug));
      }
      const lines = await Promise.all(
        keys.map((key) => this.reader.findIndexLines(source, localKey, key))
      );
      return [...new Set(
        lines.flatMap((result) =>
          (result ?? []).flatMap((line) => Object.keys(line.ref))
        )
      )];
    };

    // Any changed target can affect the resolved relation of existing rows.
    for (const entry of originalEntries) {
      for (const sourceRsc of allSourceConfigs) {
        for (const rel of Object.values(sourceRsc.relations ?? {})) {
          if (isThroughRelation(rel)) {
            if (rel.through === entry.source) {
              const keys = await entryValues(entry, rel.throughForeignKey);
              addAffectedSlugs(
                sourceRsc.name,
                await findReferencingSlugs(
                  sourceRsc.name,
                  rel.sourceLocalKey,
                  keys
                )
              );
            }

            if (rel.to === entry.source) {
              const targetKeys = new Set(await entryValues(entry, rel.targetForeignKey));
              if (targetKeys.size) {
                // throughLocalKey has no guaranteed generated index. Scan the
                // current through records; changed/deleted through records are
                // separately covered by the through-source branch above.
                if (!throughRecordsBySource.has(rel.through)) {
                  throughRecordsBySource.set(
                    rel.through,
                    this.sourceLoader.loadBySourceName(rel.through)
                  );
                }
                const throughRecords = await throughRecordsBySource.get(rel.through)!;
                const throughKeys = uniqueValues(
                  throughRecords
                    .filter((record) =>
                      resolveField(record, rel.throughLocalKey).some((key) =>
                        targetKeys.has(key)
                      )
                    )
                    .map((record) => resolveField(record, rel.throughForeignKey))
                );
                addAffectedSlugs(
                  sourceRsc.name,
                  await findReferencingSlugs(
                    sourceRsc.name,
                    rel.sourceLocalKey,
                    throughKeys
                  )
                );
              }
            }
          } else if (rel.to === entry.source) {
            const keys = await entryValues(entry, rel.foreignKey);
            addAffectedSlugs(
              sourceRsc.name,
              await findReferencingSlugs(sourceRsc.name, rel.localKey, keys)
            );
          }
        }
      }
    }

    const originalSlugsBySource = new Map<string, Set<string>>();
    for (const entry of originalEntries) {
      if (!originalSlugsBySource.has(entry.source)) {
        originalSlugsBySource.set(entry.source, new Set());
      }
      originalSlugsBySource.get(entry.source)!.add(entry.slug);
    }

    const propagatedEntries: DiffEntry[] = [];
    for (const [source, candidateSlugs] of affectedSlugs) {
      const alreadyChanged = originalSlugsBySource.get(source) ??
        new Set<string>();
      const records = await loadCurrent(
        source,
        [...candidateSlugs].filter((slug) => !alreadyChanged.has(slug))
      );
      for (const { slug } of records) {
        propagatedEntries.push({ status: "M", source, slug });
      }
    }

    diffEntries = [...originalEntries, ...propagatedEntries];
    const entryGroup: EntryGroup = new Map();
    const touched = new Set<string>();
    const emptiedDirs = new Set<string>();
    const removeFile = async (path: string) => {
      try {
        await this.repository.removeFile(path);
      } catch (error) {
        const isEnoent = typeof error === "object" && error !== null &&
          "code" in error && error.code === "ENOENT";
        if (!isNotFoundError(error) && !isEnoent) throw error;
      }
    };
    const removeGzipSibling = async (path: string) => {
      if (touched.has(path)) return;
      const gzipPath = path + ".gz";
      if (await this.repository.exists(gzipPath)) await removeFile(gzipPath);
    };
    const writeIndexFile = async (path: string, data: string) => {
      await removeGzipSibling(path);
      await this.repository.writeFile(path, data);
      touched.add(path);
    };
    const removeIndexFile = async (path: string) => {
      await removeGzipSibling(path);
      await removeFile(path);
      touched.add(path);
      emptiedDirs.add(toParent(path));
    };

    for (const entry of diffEntries) {
      const replaces = entry.status === "A" &&
        await previousRef(this.resolver.resolveOne(entry.source), entry.slug);
      const statuses: Array<"A" | "D"> = entry.status === "M" || replaces
        ? ["D", "A"]
        : [entry.status];
      if (!entryGroup.has(entry.source)) entryGroup.set(entry.source, new Map());
      const source = entryGroup.get(entry.source)!;
      for (const status of statuses) {
        if (!source.has(status)) source.set(status, new Set());
        source.get(status)!.add({ slug: entry.slug });
      }
    }

    const diffMap = new Map<string, Map<string, DiffEntry>>();
    for (const e of diffEntries) {
      if (!diffMap.has(e.source)) diffMap.set(e.source, new Map());
      diffMap.get(e.source)!.set(e.slug, e);
    }

    const changedRows = new Map<string, Set<SourceRecord>>();
    const addedRecords = new Map<string, Map<string, SourceRecord>>();
    const deletedRecords = new Map<string, Map<string, SourceRecord>>();
    const deletedRows = new Set<SourceRecord>();

    for (const [source, entries] of entryGroup.entries()) {
      const rsc = this.resolver.resolveOne(source);
      if (!rsc.indexes) continue;

      /* --- 1. Load current records and old-value delete records --- */
      const addOrMod = entries.get("A") ?? new Set();
      const delOnly = entries.get("D") ?? new Set();

      const slugsToLoad = [...addOrMod].map((p) => p.slug);

      /* --- 2. 実ファイルをロード (存在する想定だけ) -------------- */
      const loaded = await loadCurrent(source, slugsToLoad);

      if (!changedRows.has(rsc.name)) changedRows.set(rsc.name, new Set());
      addedRecords.set(rsc.name, new Map(loaded.map((rec) => [rec.slug, rec])));
      deletedRecords.set(rsc.name, new Map());

      /* 2-A. 取得できたレコードはそのまま */
      loaded.forEach((rec) => changedRows.get(rsc.name)!.add(rec));

      const loadedSlugs = new Set(loaded.map((r) => r.slug));

      /* 2-B. 取得できなかった slug は擬似レコード */
      for (const slug of slugsToLoad) {
        if (loadedSlugs.has(slug)) continue; // 取れている
        const diff = diffMap.get(source)!.get(slug);
        if (!diff) continue; // 保険
        changedRows.get(rsc.name)!.add(makePseudo(diff));
      }

      /* --- 3. 削除 (D) は必ず擬似レコード ----------------------- */
      for (const { slug } of delOnly) {
        const diff = diffMap.get(source)!.get(slug);
        if (!diff) continue;
        const record = makePseudo({
          ...diff,
          fields: diff.status === "M" ? diff.oldFields : diff.fields,
        });
        changedRows.get(rsc.name)!.add(record);
        deletedRecords.get(rsc.name)!.set(slug, record);
        deletedRows.add(record);
      }
    }

    function makePseudo(diff: DiffEntry): SourceRecord {
      const record = { ...diff.fields, slug: diff.slug } as SourceRecord;
      Object.defineProperty(record, PSEUDO_FIELDS, {
        value: diff.fields ?? {},
        enumerable: true,
      });
      return record;
    }

    // Index lookups still describe the previous state. Additions use current
    // records, while deletions use old diff fields.
    const collectTargets = async (
      sourceName: string,
      slugs: string[],
      view: "A" | "D"
    ): Promise<SourceRecord[]> => {
      const added = addedRecords.get(sourceName);
      const deleted = deletedRecords.get(sourceName);
      const unique = [...new Set(slugs)];
      const records = await loadCurrent(
        sourceName,
        unique.filter((slug) => !deleted?.has(slug) && !added?.has(slug))
      );
      const targets = new Map(records.map((record) => [record.slug, record]));
      if (view === "A") {
        for (const [slug, record] of added ?? []) targets.set(slug, record);
      } else {
        for (const slug of unique) {
          const record = deleted?.get(slug);
          if (record) targets.set(slug, record);
        }
      }
      return [...targets.values()].sort((a, b) => compareOrdinal(a.slug, b.slug));
    };

    const findSlugs = async (
      sourceName: string,
      field: string,
      keys: string[]
    ): Promise<string[]> => {
      const rsc = this.resolver.resolveOne(sourceName);
      if (field === "slug" && rsc.indexes?.slug) {
        const slugs = await Promise.all(keys.map(async (key) =>
          (await previousRef(rsc, key)) ? key : undefined
        ));
        return slugs.filter((slug): slug is string => slug !== undefined);
      }
      const lines = await Promise.all(
        keys.map((key) => this.reader.findIndexLines(sourceName, field, key))
      );
      return [...new Set(
        lines.flatMap((result) =>
          (result ?? []).flatMap((line) => Object.keys(line.ref))
        )
      )];
    };

    const relationData: IncrementalRelationData = new Map();
    for (const [sourceName, data] of changedRows) {
      const rsc = this.resolver.resolveOne(sourceName);
      const sourceRelations = new Map<
        string,
        { A: IncrementalView; D: IncrementalView }
      >();
      relationData.set(sourceName, sourceRelations);
      for (const [key, rel] of Object.entries(rsc.relations ?? {})) {
        const buildView = async (view: "A" | "D"): Promise<IncrementalView> => {
          const rows = [...data].filter(
            (row) => deletedRows.has(row) === (view === "D")
          );
          const localKey = isThroughRelation(rel) ? rel.sourceLocalKey : rel.localKey;
          const keys = rows.flatMap((row) => resolveField(row, localKey));
          if (isThroughRelation(rel)) {
            const throughRecords = rows.length === 0 ? [] :
              await collectTargets(
                rel.through,
                await findSlugs(
                  rel.through,
                  rel.throughForeignKey,
                  keys
                ),
                view
              );
            const toRecords = rows.length === 0 ? [] :
              await collectTargets(
                rel.to,
                await findSlugs(
                  rel.to,
                  rel.targetForeignKey,
                  throughRecords.flatMap((row) => resolveField(row, rel.throughLocalKey))
                ),
                view
              );
            return {
              throughRecords,
              toRecords,
              throughMap: buildForeignKeyMap(throughRecords, rel.throughForeignKey),
              targetMap: buildForeignKeyMap(toRecords, rel.targetForeignKey),
            };
          }
          const targets = rows.length === 0 ? [] :
            await collectTargets(
              rel.to,
              await findSlugs(
                rel.to,
                rel.foreignKey,
                keys
              ),
              view
            );
          return {
            targets,
            foreignMap: buildForeignKeyMap(targets, rel.foreignKey),
          };
        };
        sourceRelations.set(key, {
          A: await buildView("A"),
          D: await buildView("D"),
        });
      }
    }

    const previousTargetValues = async (source: string, slug: string, field: string) => {
      const rsc = this.resolver.resolveOne(source);
      if (field === "") return await previousRef(rsc, slug) ? [String({})] : [];
      const diff = originalSlugsBySource.get(source)?.has(slug) ? diffMap.get(source)?.get(slug) : undefined;
      const old = diff?.status === "D" ? diff.fields : diff?.oldFields;
      if (Object.hasOwn(old ?? {}, field)) return uniqueValues([old?.[field]]);
      if (!await previousRef(rsc, slug)) return [];
      if (diff) {
        return (await previousFieldRows(rsc, slug, field)).filter(({ vs }) => vs === slug).map(({ v }) => v);
      }
      const [record] = await loadCurrent(source, [slug]);
      return record ? resolveIndexValues(record, field, undefined) : [];
    };

    const relationMayHaveChanged = async (
      rsc: RSC, relation: NonNullable<RSC["relations"]>[string], article: SourceRecord
    ) => {
      const { slug } = article;
      if (originalSlugsBySource.get(relation.to)?.has(slug)) return true;
      const through = isThroughRelation(relation);
      if (through && originalSlugsBySource.has(relation.through)) return true;
      if (!originalSlugsBySource.get(rsc.name)?.has(slug)) return false;
      const key = through ? relation.sourceLocalKey : relation.localKey;
      if (key === "slug") return false;
      const oldFields = diffMap.get(rsc.name)?.get(slug)?.oldFields;
      const previous = Object.hasOwn(oldFields ?? {}, key)
        ? uniqueValues([oldFields?.[key]])
        : uniqueValues((await previousFieldRows(rsc, slug, key)).map(({ v }) => v));
      const current = new Set(resolveField(article, key));
      return previous.length !== current.size || previous.some((value) => !current.has(value));
    };

    // Read old rows across all sources before rewriting any of their indexes.
    const updates = [];
    for (const [source, rows] of changedRows) {
      const rsc = this.resolver.resolveOne(source);
      const relations = rsc.relations ?? {};
      const missingCustomFields = Object.keys(this.resolver["sources"]?.[source]?.customIndex ?? {})
        .filter((field) => !Object.hasOwn(this.customIndexers, `${source}.${field}`));
      const warnedCustomFields = new Set<string>();
      const records = [...rows].map((row) => {
        const result = { ...row };
        for (const [key, rel] of Object.entries(relations)) {
          const view = relationData.get(rsc.name)!.get(key)![
            deletedRows.has(row) ? "D" : "A"
          ];
          if (isThroughRelation(rel)) {
            const throughView = view as IncrementalThroughView;
            result[key] = resolveThroughRelation(
              row,
              rel,
              throughView.throughRecords,
              throughView.toRecords,
              throughView.targetMap,
              throughView.throughMap
            );
          } else {
            const directView = view as IncrementalDirectView;
            result[key] = resolveDirectRelation(
              row,
              rel,
              directView.targets,
              directView.foreignMap
            );
          }
        }
        return { record: result, original: row };
      });

      const currentFields = [];
      for (const { record, original } of records) {
        if (deletedRows.has(original)) continue;
        const indexed = this.extractIndexField(record, original, rsc);
        const { slug, values } = indexed;
        const diff = diffMap.get(source)?.get(slug);
        for (const field of missingCustomFields) {
          const items = new Map<string, { value: string; refSlug: string }>();
          const add = (value: string, refSlug: string) =>
            items.set(JSON.stringify([value, refSlug]), { value, refSlug });
          for (const { value, refSlug } of values.get(field) ?? []) add(value, refSlug);
          const supplied = Object.hasOwn(diff?.fields ?? {}, field) ? diff?.fields?.[field] : undefined;
          for (const value of uniqueValues([supplied])) add(value, slug);

          const suppliedOld = Object.hasOwn(diff?.oldFields ?? {}, field) ? diff?.oldFields?.[field] : undefined;
          const oldValues = new Set(uniqueValues([suppliedOld]));
          const previous = await previousFieldRows(rsc, slug, field);
          let kept = previous.filter(({ v, vs }) =>
            vs === slug && !items.has(JSON.stringify([v, slug])) && !oldValues.has(v));
          const [relation, ...path] = field.split(".");
          if (kept.length && Object.hasOwn(relations, relation) &&
              await relationMayHaveChanged(rsc, relations[relation], original)) {
            const oldTargetValues = new Set(await previousTargetValues(relations[relation].to, slug, path.join(".")));
            kept = kept.filter(({ v }) => !oldTargetValues.has(v));
          }
          for (const { v } of kept) add(v, slug);
          if (items.size) values.set(field, new Set(items.values()));
          if (kept.length && originalSlugsBySource.get(source)?.has(slug) && !warnedCustomFields.has(field)) {
            this.logger?.warn?.(`[IndexBuilder] Cannot update custom index "${source}.${field}": no callback`);
            warnedCustomFields.add(field);
          }
        }
        currentFields.push(indexed);
      }

      updates.push({ rsc, records, currentFields });
    }

    for (const { rsc, records, currentFields } of updates) {
      if (!rsc.indexes) continue;
      const slugDir = rsc.indexes.slug?.dir;
      const updatedIndexFiles = new Map<string, PrefixIndexLine[]>();
      const updatedDictionaries = new Map<string, string | null>();
      const rootDictionaries = new Set(Object.values(rsc.indexes).map(({ dir }) => toP(dir)));
      for (const status of ["D", "A"] as const) {
        const statusRecords = records.filter(({ original }) =>
          deletedRows.has(original) === (status === "D")
        );
        if (!statusRecords.length) continue;
        const deletesByPath = new Map<string, Set<string>>();
        const previousPrefixes = new Map<string, Map<string, Set<string>>>();
        if (status === "D") {
          for (const { original: { slug } } of statusRecords) {
            const previous = await previousRef(rsc, slug);
            if (!previous) continue;

            const paths = new Map<string, Set<string>>();
            previousPrefixes.set(slug, paths);
            for (const [field, index] of Object.entries(rsc.indexes)) {
              const prefixes = previous[field] ?? [];
              if (prefixes.length) paths.set(field, new Set(prefixes));
              for (const prefix of prefixes) {
                const path = toI(index.dir, prefix);
                if (!deletesByPath.has(path)) deletesByPath.set(path, new Set());
                deletesByPath.get(path)!.add(slug);
              }
            }
          }
        }

        const fields = status === "A" ? currentFields :
          statusRecords.filter(({ original }) => !previousPrefixes.has(original.slug))
            .map(({ record, original }) => this.extractIndexField(record, original, rsc, false));
        const prefixes = this.getPrefixIndexPathByResolvedRecords(fields, rsc);
        const entries = this.createIndexLines(fields, prefixes, rsc, status);
        for (const [slug, paths] of previousPrefixes) prefixes.set(slug, paths);

        for (const path of new Set([...entries.keys(), ...deletesByPath.keys()])) {
          const updated = updatedIndexFiles.get(path);
          const exists = updated ? updated.length > 0 : await this.repository.exists(path);
          const data = new Map<string, PrefixIndexLine>();
          const key = (line: PrefixIndexLine, slug: string) => JSON.stringify([line.v, line.vs, slug]);
          const isSlugFile = slugDir && path.startsWith(slugDir);
          if (exists) {
            const lines = updated ??
              (isSlugFile || (status === "D" && previousFiles.has(path))
                ? [...(await previousRows(path)).values()].flat()
                : (await this.repository.readFile(path)).split("\n")
                    .filter((line) => line.trim()).map((line): PrefixIndexLine => JSON.parse(line)));
            for (const line of lines) {
              for (const [slug, ref] of Object.entries(line.ref)) {
                if (deletesByPath.get(path)?.has(slug)) continue;
                data.set(key(line, slug), { ...line, ref: { [slug]: ref } });
              }
            }
          }

          for (const [entryStatus, contentEntries] of entries.get(path) ?? []) {
            for (const line of contentEntries) {
              const rowKey = key(line, Object.keys(line.ref)[0]);
              if (entryStatus === "A") data.set(rowKey, line);
              else data.delete(rowKey);
            }
          }

          const lines = [...data.values()].sort(compareIndexLines);
          if (status === "D") updatedIndexFiles.set(path, lines);
          if (lines.length) {
            const raw = lines.map((line) => JSON.stringify(line)).join("\n");
            await writeIndexFile(path, raw);
          } else if (exists) {
            await removeIndexFile(path);
          }
        }

        for (const [path, value] of this.collectPrefixDirs(prefixes, rsc)) {
          const previous = updatedDictionaries.get(path);
          const exists = previous !== undefined ? previous !== null : await this.repository.exists(path);
          const raw = previous ?? (exists ? await this.repository.readFile(path) : "");
          const existing = new Set(parsePrefixDict(raw));
          for (const prefix of value) {
            if (status === "A") {
              existing.add(prefix);
            } else {
              const child = joinPath(toParent(path), prefix);
              const indexPath = toI(child);
              const dictPath = toP(child);
              const hasIndex = updatedIndexFiles.has(indexPath)
                ? updatedIndexFiles.get(indexPath)!.length > 0 : await this.repository.exists(indexPath);
              const hasDict = updatedDictionaries.has(dictPath)
                ? updatedDictionaries.get(dictPath) !== null : await this.repository.exists(dictPath);
              if (!hasIndex && !hasDict) {
                existing.delete(prefix);
              }
            }
          }

          const updated = [...existing].sort(compareOrdinal).join("\n");
          const keep = existing.size > 0 || (rootDictionaries.has(path) &&
            await this.repository.exists(toI(toParent(path))));
          if (status === "D") updatedDictionaries.set(path, keep ? updated : null);
          if (!keep && exists) {
            await removeIndexFile(path);
          } else if (keep && (!exists || updated !== raw)) {
            await writeIndexFile(path, updated);
          }
        }
      }
    }

    for (const dir of emptiedDirs) {
      if (!(await this.repository.exists(dir))) continue;
      let files: string[];
      try {
        files = await this.repository.listFiles(dir);
      } catch {
        continue;
      }
      if (!files.length && !(await this.repository.exists(toI(dir))) &&
          !(await this.repository.exists(toP(dir)))) {
        await this.repository.removeDir(dir);
      }
    }

    return [...touched];
  }

  /**
   * Builds indexable records for a single source (with joined relations).
   */
  private async buildRecords(rsc: RSC) {
    const relations = rsc.relations ?? {};

    const sourceNames = new Set<string>([rsc.name]);
    for (const rel of Object.values(relations)) {
      if (isThroughRelation(rel)) {
        sourceNames.add(rel.through);
        sourceNames.add(rel.to);
      } else {
        sourceNames.add(rel.to);
      }
    }

    const loadedArrays = await Promise.all(
      Array.from(sourceNames).map((sourceName) =>
        this.sourceLoader.loadBySourceName(sourceName).then((records) =>
          records.sort((a, b) => compareOrdinal(a.slug, b.slug))
        )
      )
    );
    const dataMap = Array.from(sourceNames).reduce<
      Record<string, SourceRecord[]>
    >((acc, key, i) => ((acc[key] = loadedArrays[i]), acc), {});

    // create pre-cache for relation map
    const relationMaps: RelationMaps = {};
    for (const [key, rel] of Object.entries(relations)) {
      if (isThroughRelation(rel)) {
        relationMaps[key] = {
          targetMap: buildForeignKeyMap(dataMap[rel.to], rel.targetForeignKey),
          throughMap: buildForeignKeyMap(
            dataMap[rel.through],
            rel.throughForeignKey
          ),
        };
      } else {
        relationMaps[key] = {
          foreignMap: buildForeignKeyMap(dataMap[rel.to], rel.foreignKey),
        };
      }
    }

    const records = dataMap[rsc.name].map((row) => {
      const result = { ...row };

      // resolve relations
      for (const [key, rel] of Object.entries(relations)) {
        if (isThroughRelation(rel)) {
          result[key] = resolveThroughRelation(
            row,
            rel,
            dataMap[rel.through],
            dataMap[rel.to],
            (relationMaps[key] as ThroughRelationMap).targetMap,
            (relationMaps[key] as ThroughRelationMap).throughMap
          );
        } else {
          result[key] = resolveDirectRelation(
            row,
            rel,
            dataMap[rel.to],
            (relationMaps[key] as DirectRelationMap).foreignMap
          );
        }
      }

      return { record: result, original: row };
    });

    return records;
  }

  /**
   * Organize the prefix directory paths for each index file location from resolved records.
   */
  private getPrefixIndexPathByResolvedRecords(
    records: ReturnType<IndexBuilder["extractIndexField"]>[],
    rsc: RSC
  ): Map<string, Map<string, Set<string>>> {
    const indexes = rsc.indexes!;
    const prefixes = new Map<string, Map<string, Set<string>>>();

    for (const { slug, values } of records) {
      const paths = new Map<string, Set<string>>();
      for (const field of Object.keys(indexes)) {
        const entries = values.get(field);
        if (!entries) continue;
        paths.set(field, new Set(
          [...entries].map(({ value }) => getPrefixIndexPath(value, indexes[field].depth))
        ));
      }
      prefixes.set(slug, paths);
    }

    return prefixes;
  }

  /**
   * Organize the map of search keys for the PrefixIndexLine.
   */
  private createIndexLines(
    records: ReturnType<IndexBuilder["extractIndexField"]>[],
    prefixes: Map<string, Map<string, Set<string>>>,
    rsc: RSC,
    statusOverride: "A" | "D" = "A"
  ) {
    const indexes = rsc.indexes!;
    const indexFields = Object.keys(indexes);

    const slugsPerFieldKeys = new Map<
      string,
      Map<
        string,
        Map<
          string, // value
          Map<string, true> // refSlug → true
        >
      >
    >();

    for (const line of records) {
      if (!slugsPerFieldKeys.has(line.slug)) {
        slugsPerFieldKeys.set(line.slug, new Map());
      }
      const slugMap = slugsPerFieldKeys.get(line.slug)!;

      for (const field of indexFields) {
        if (!slugMap.has(field)) {
          slugMap.set(field, new Map());
        }
        const fieldMap = slugMap.get(field)!;

        const indexValueSlugs = line.values.get(field);
        if (!indexValueSlugs) continue;

        for (const { value, refSlug } of indexValueSlugs) {
          if (!fieldMap.has(value)) {
            fieldMap.set(value, new Map());
          }
          fieldMap.get(value)!.set(refSlug, true);
        }
      }
    }

    // if the reference destination 'vs' (value slug) is different, even if 'v' (value) is the same, it will be a different index.
    const entriesByStatus = new Map<
      string, // path
      Map<DiffEntry["status"], PrefixIndexLine[]>
    >();

    for (const [slug, fieldMap] of slugsPerFieldKeys) {
      for (const [fieldName, valueMap] of fieldMap) {
        for (const [value, refMap] of valueMap) {
          for (const [refSlug] of refMap) {
            const indexConfig = indexes[fieldName];
            const root = getPrefixIndexPath(value, indexConfig.depth);
            const path = toI(indexConfig.dir, root);

            const status = statusOverride;

            const entry = {
              v: value,
              vs: refSlug,
              ref: mapSetToObject(new Map([[slug, prefixes.get(slug)!]])),
            };

            if (!entriesByStatus.has(path)) {
              entriesByStatus.set(path, new Map());
            }

            const statusMap = entriesByStatus.get(path)!;

            if (!statusMap.has(status)) {
              statusMap.set(status, []);
            }

            statusMap.get(status)!.push(entry);
          }
        }
      }
    }

    return entriesByStatus;
  }

  /**
   * Get converted PrefixIndex paths.
   */
  private collectPrefixDirs(
    data: Map<string, Map<string, Set<string>>>,
    rsc: RSC
  ): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();

    if (!rsc.indexes) throw new Error(`[${rsc.name}] has no indexes configured`);

    for (const fieldMap of data.values()) {
      for (const [fieldName, prefixes] of fieldMap.entries()) {
        const indexConfig = rsc.indexes[fieldName];
        for (const prefix of prefixes) {
          if (!prefix) {
            if (!result.has(indexConfig.dir)) result.set(indexConfig.dir, new Set());
            continue;
          }
          const parts = prefix.split("/");

          let path = indexConfig.dir;
          for (let i = 0; i < parts.length; i++) {
            const dir = parts[i];

            if (!result.has(path)) result.set(path, new Set());
            result.get(path)!.add(dir);

            path += dir + "/";
          }
        }
      }
    }

    // convert to prefix index file path list
    const final = new Map<string, Set<string>>();
    for (const [dir, items] of Array.from(result).reverse()) {
      final.set(toP(dir), new Set([...items].sort(compareOrdinal)));
    }

    return final;
  }

  /**
   * Extract index field from SourceRecord.
   */
  private extractIndexField(record: SourceRecord, original: SourceRecord, rsc: RSC, runCustomIndexers = true) {
    const indexFields = Object.keys(rsc.indexes ?? {});
    const values: Map<
      string,
      Set<{ value: string; refSlug: string }>
    > = new Map();

    for (const field of indexFields) {
      const ref = field.split(".").shift() ?? "";
      const rest = field.split(".").slice(1).join(".");

      if (rsc.relations?.hasOwnProperty(ref) && rest) {
        const relationTargets = record[ref];
        const targets = Array.isArray(relationTargets)
          ? relationTargets
          : relationTargets == null ? [] : [relationTargets];

        for (const target of targets) {
          const targetValues = resolveIndexValues(target, rest, undefined);
          if (targetValues.length === 0) continue;
          if (!values.has(field)) values.set(field, new Set());
          for (const value of targetValues) {
            values.get(field)?.add({ value, refSlug: target.slug });
          }
        }
        continue;
      }

      const relation = rsc.relations?.[ref];
      const isRawLocalKey = field === ref && relation &&
        field === (isThroughRelation(relation) ? relation.sourceLocalKey : relation.localKey);
      const valueArr = isRawLocalKey
        ? resolveIndexValues(original, field, undefined)
        : resolveIndexValues(record, field, rsc.relations);
      let valueSlugs = new Array(valueArr.length).fill(original.slug);
      if (!isRawLocalKey && rsc.relations?.hasOwnProperty(ref)) {
        valueSlugs = resolveField(record, `${ref}.slug`);
      }

      for (let i = 0; valueArr.length > i; i++) {
        if (valueArr[i] != null) {
          if (!values.has(field)) values.set(field, new Set());
          values
            .get(field)
            ?.add({ value: valueArr[i], refSlug: valueSlugs[i] });
        }
      }
    }

    if (runCustomIndexers && rsc.indexes && this.customIndexers) {
      for (const [customName, _] of Object.entries(rsc.indexes)) {
        if (
          !Object.prototype.hasOwnProperty.call(
            this.customIndexers,
            `${rsc.name}.${customName}`
          )
        )
          continue;

        try {
          const pseudoFields = (record as SourceRecord & {
            [PSEUDO_FIELDS]?: Record<string, unknown>;
          })[PSEUDO_FIELDS];
          if (pseudoFields && Object.hasOwn(pseudoFields, customName)) continue;

          const callback = this.customIndexers[`${rsc.name}.${customName}`];
          const customValue = callback(record);
          const items = Array.isArray(customValue) ? customValue.flat(Infinity) : [customValue];
          for (const item of items) {
            if (item == null) continue;
            if (!values.has(customName)) values.set(customName, new Set());
            values.get(customName)!.add({ value: String(item), refSlug: original.slug });
          }
        } catch (e) {
          this.logger?.warn?.(
            `[IndexBuilder] Custom indexer for "${customName}" threw error: ${e}`
          );
        }
      }
    }

    return { slug: original.slug, values };
  }
}
