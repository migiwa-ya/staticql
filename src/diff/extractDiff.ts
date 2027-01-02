import path from "path";
import { parseByType } from "../parser/index.js";
import { DiffEntry, StaticQLConfig, Validator } from "../index.js";
import { GitDiffProvider, DiffProvider } from "./providers/index.js";
import {
  SourceConfigResolver as Resolver,
  ResolvedSourceConfig,
} from "../SourceConfigResolver.js";
import { resolveField } from "../utils/field.js";
import { asArray } from "../utils/normalize.js";
import { isThroughRelation } from "../constants.js";

export interface ExtractDiffOpts {
  baseRef: string;
  headRef: string;
  baseDir: string;
  config: StaticQLConfig;
  customIndexers?: Record<string, (rec: any) => unknown>;
  validator?: Validator;
  diffProvider?: DiffProvider;
}

export async function extractDiff(opts: ExtractDiffOpts): Promise<DiffEntry[]> {
  const { config, customIndexers = {}, diffProvider } = opts;
  const provider = diffProvider ?? new GitDiffProvider(opts.baseDir);
  const baseRef = opts.baseRef ?? "origin/main";
  const headRef = opts.headRef ?? "HEAD";

  const resolver = new Resolver(config.sources);
  const resolved = resolver.resolveAll();
  const results: DiffEntry[] = [];

  /* -------- helpers -------- */
  const parse = async (
    text: string | null,
    type: string,
    pathSlug: string
  ): Promise<any[]> => {
    if (text == null) return [];

    const parsed = await parseByType(type, { rawContent: text });
    const isArray = Array.isArray(parsed);
    return asArray(parsed).map((rec) => ({
      ...rec,
      slug: !isArray || rec.slug == null || rec.slug === "" ? pathSlug : String(rec.slug),
    }));
  };

  /* -------- git diff -------- */
  const diffLines = await provider.diffLines(baseRef, headRef);
  // GitDiffProvider already reports paths relative to its working directory.
  const relativeBaseDir = provider instanceof GitDiffProvider || path.isAbsolute(opts.baseDir)
    ? "."
    : path.posix.normalize(opts.baseDir).replace(/^\.\//, "").replace(/\/$/, "");
  const baseDirPrefix = relativeBaseDir && relativeBaseDir !== "." ? `${relativeBaseDir}/` : "";

  /* -------- main loop ------- */
  for (const { status: stat, path: filePath } of diffLines) {
    let filePathBase = (path.isAbsolute(filePath)
      ? path.relative(opts.baseDir || ".", filePath).split(path.sep).join("/")
      : filePath).replace(/\/$/, "");
    if (baseDirPrefix && filePath.startsWith(baseDirPrefix)) {
      filePathBase = filePathBase.slice(baseDirPrefix.length);
    }

    const sources = resolved.filter((s) => Resolver.sourceFilePatternTest(s.pattern, filePathBase));
    if (!sources.length) continue;

    const headText = stat === "A" || stat === "M"
      ? await provider.gitShow(headRef, filePath)
      : null;
    const baseText = stat === "D" || stat === "M"
      ? await provider.gitShow(baseRef, filePath)
      : null;

    for (const rsc of sources) {
      const slug = Resolver.getSlugFromPath(rsc.pattern, filePathBase);
      const headRecs = await parse(headText, rsc.type, slug);
      const baseRecs = await parse(baseText, rsc.type, slug);

      if (stat === "A") headRecs.forEach((rec) => emit("A", rec, rsc));
      if (stat === "D") baseRecs.forEach((rec) => emit("D", rec, rsc));
      if (stat === "M") {
        const becameEmpty = rsc.type === "markdown" && headText === "" && baseText !== "";
        processModified(headRecs, baseRecs, rsc, becameEmpty);
      }
    }
  }

  return results;

  /* ===== local fns ============================================= */

  function buildFields(rec: any, rsc: ResolvedSourceConfig) {
    const out: Record<string, unknown> = {};

    for (const key of Object.keys(rsc.indexes ?? {})) {
      const customKey = `${rsc.name}.${key}`;
      const customFn = customIndexers[customKey];

      if (customFn) {
        // customIndex
        out[key] = customFn(rec);
      } else {
        // index / relation localKey
        out[key] = resolveField(rec, key);
      }
    }

    // Preserve fields used by configured relation indexes on other sources.
    // These values are needed to remove stale relation index entries and to
    // rebuild the affected entries when a related record changes.
    for (const indexedSource of resolved) {
      for (const [relationKey, rel] of Object.entries(indexedSource.relations ?? {})) {
        if (isThroughRelation(rel) && rel.through === rsc.name && rel.throughLocalKey !== "slug") {
          if (!Object.hasOwn(out, rel.throughLocalKey)) {
            out[rel.throughLocalKey] = resolveField(rec, rel.throughLocalKey);
          }
        }

        if (rel.to !== rsc.name) continue;
        const prefix = `${relationKey}.`;
        for (const indexedField of Object.keys(indexedSource.indexes ?? {})) {
          if (!indexedField.startsWith(prefix)) continue;
          const field = indexedField.slice(prefix.length);
          if (!Object.hasOwn(out, field)) out[field] = resolveField(rec, field);
        }
      }
    }

    return out;
  }

  function emit(
    status: "A" | "D" | "M",
    rec: any,
    rsc: ResolvedSourceConfig,
    oldRec?: any,
    becameEmpty = false
  ) {
    const fields = buildFields(rec, rsc);
    const oldFields = oldRec ? buildFields(oldRec, rsc) : undefined;

    if (
      status === "M" &&
      oldRec &&
      !becameEmpty &&
      JSON.stringify(fields) === JSON.stringify(oldFields)
    )
      return;

    fields["slug"] = rec.slug;
    if (oldFields) oldFields["slug"] = rec.slug;

    results.push({
      status,
      source: rsc.name,
      slug: rec.slug,
      fields,
      ...(status === "M" && oldFields ? { oldFields } : {}),
    });
  }

  function processModified(
    head: any[],
    base: any[],
    rsc: ResolvedSourceConfig,
    becameEmpty: boolean
  ) {
    const hm = new Map(head.map((r) => [r.slug, r]));
    const bm = new Map(base.map((r) => [r.slug, r]));

    for (const s of hm.keys()) if (!bm.has(s)) emit("A", hm.get(s), rsc);
    for (const s of bm.keys()) if (!hm.has(s)) emit("D", bm.get(s), rsc);
    for (const s of hm.keys())
      if (bm.has(s)) emit("M", hm.get(s), rsc, bm.get(s), becameEmpty);
  }
}
