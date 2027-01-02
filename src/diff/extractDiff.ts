import { realpath } from "node:fs/promises";
import { inspect, type InspectOptions } from "node:util";
import path from "path";
import { parseByType } from "../parser/index.js";
import { DiffEntry, StaticQLConfig, Validator } from "../index.js";
import { GitDiffProvider, GitHubDiffProvider, DiffProvider, DiffLine } from "./providers/index.js";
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

function isOutside(relative: string, separator: string, isAbsolute: (path: string) => boolean): boolean {
  return relative === ".." || relative.startsWith(".." + separator) || isAbsolute(relative);
}

async function resolveDirectory(directory: string): Promise<string> {
  const absolute = path.resolve(directory);
  try {
    return await realpath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return absolute;
    throw error;
  }
}

async function resolveGitBaseDirectory(
  baseDir: string, providerDir: string, cwdBase: string, diffLines: DiffLine[]
): Promise<string> {
  const providerBase = path.resolve(providerDir, baseDir);
  if (providerBase === cwdBase) return cwdBase;
  const cwdBaseIsInside = !isOutside(path.relative(providerDir, cwdBase), path.sep, path.isAbsolute);
  let preferCwd = false;
  if (cwdBaseIsInside) {
    try {
      return await realpath(cwdBase);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const cwd = await resolveDirectory(process.cwd());
    preferCwd = isOutside(path.relative(providerDir, cwd), path.sep, path.isAbsolute);
  }

  try {
    const directory = await realpath(providerBase);
    return preferCwd ? cwdBase : directory;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }

  let cwdBaseMissing = cwdBaseIsInside;
  if (!cwdBaseIsInside) {
    try {
      await realpath(cwdBase);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      cwdBaseMissing = true;
    }
  }
  if (cwdBaseMissing) {
    const containsDiff = (directory: string) => diffLines.some(({ path: file }) => {
      const relative = path.relative(directory, path.resolve(providerDir, file));
      return relative !== "" && !isOutside(relative, path.sep, path.isAbsolute);
    });
    const inCwd = containsDiff(cwdBase);
    const inProvider = containsDiff(providerBase);
    if (inCwd !== inProvider) return inCwd ? cwdBase : providerBase;
  }

  return !cwdBaseIsInside && isOutside(path.relative(cwdBase, providerDir), path.sep, path.isAbsolute)
    ? providerBase : cwdBase;
}

function customRelativePath(filePath: string, baseDir: string): string {
  const normalize = (value: string) => path.posix.normalize(value.replaceAll("\\", "/")).replace(/\/$/, "");
  const file = normalize(filePath);
  const base = normalize(baseDir);
  if (file.startsWith("/")) {
    const absoluteBase = normalize(path.resolve(baseDir));
    const relative = path.posix.relative(absoluteBase || "/", file);
    if (!isOutside(relative, "/", path.posix.isAbsolute)) return relative;
  }

  const logical = file.replace(/^\/+/, "").replace(/^\.\//, "");
  return base && base !== "." && !base.startsWith("/") && logical.startsWith(base + "/")
    ? logical.slice(base.length + 1) : logical;
}

function sameArticle(record: unknown, previous: unknown): boolean {
  const options: InspectOptions = {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    breakLength: Infinity,
    compact: true,
    customInspect: false,
    sorted: false,
  };
  try {
    return inspect(record, options) === inspect(previous, options);
  } catch {
    return false;
  }
}

export async function extractDiff(opts: ExtractDiffOpts): Promise<DiffEntry[]> {
  const { config, customIndexers = {}, diffProvider } = opts;
  const baseDir = opts.baseDir || ".";
  const provider = diffProvider ?? new GitDiffProvider(baseDir);
  const baseRef = opts.baseRef ?? "origin/main";
  const headRef = opts.headRef ?? "HEAD";

  const resolver = new Resolver(config.sources);
  const resolved = resolver.resolveAll();
  const compareArticles = new Set<string>();
  for (const rsc of resolved) {
    const fields = Object.keys(config.sources[rsc.name].customIndex ?? {});
    if (!fields.length) continue;
    compareArticles.add(rsc.name);
    if (!fields.some((field) => customIndexers[`${rsc.name}.${field}`])) continue;
    for (const relation of Object.values(rsc.relations ?? {})) {
      compareArticles.add(relation.to);
      if (isThroughRelation(relation)) compareArticles.add(relation.through);
    }
  }
  const results: DiffEntry[] = [];

  /* -------- helpers -------- */
  const parse = async (
    text: string | null,
    type: string,
    pathSlug: string,
    keepEmpty = false
  ): Promise<any[]> => {
    if (text == null || (text === "" && !keepEmpty)) return [];

    const parsed = await parseByType(type, { rawContent: text });
    const isArray = Array.isArray(parsed);
    return asArray(parsed).map((rec) => ({
      ...rec,
      slug: !isArray || rec.slug == null || rec.slug === "" ? pathSlug : String(rec.slug),
    }));
  };

  /* -------- git diff -------- */
  const diffLines = await provider.diffLines(baseRef, headRef);
  const githubBase = provider instanceof GitHubDiffProvider
    ? path.posix.normalize(baseDir.replaceAll("\\", "/")).replace(/^(?:\.\.(?:\/|$))+/, "").replace(/\/$/, "")
    : undefined;
  let gitDirectories: [string, string] | undefined;
  if (provider instanceof GitDiffProvider) {
    const normalizedBase = path.normalize(baseDir);
    const useProviderBase = diffProvider && (normalizedBase === "." || normalizedBase === "." + path.sep);
    const providerDirectory = resolveDirectory(provider.baseDir);
    const [providerDir, cwdBase] = await Promise.all([
      providerDirectory,
      useProviderBase ? providerDirectory : resolveDirectory(baseDir),
    ]);
    const absoluteBase = diffProvider && !useProviderBase && !path.isAbsolute(baseDir)
      ? await resolveGitBaseDirectory(baseDir, providerDir, cwdBase, diffLines)
      : cwdBase;
    gitDirectories = [providerDir, absoluteBase];
  }

  /* -------- main loop ------- */
  for (const { status: stat, path: filePath } of diffLines) {
    let filePathBase: string;
    if (gitDirectories) {
      const [providerDir, absoluteBase] = gitDirectories;
      const relative = path.relative(absoluteBase, path.resolve(providerDir, filePath));
      if (isOutside(relative, path.sep, path.isAbsolute)) continue;
      filePathBase = relative.split(path.sep).join("/");
    } else if (githubBase !== undefined
      && !path.isAbsolute(baseDir) && !path.posix.isAbsolute(githubBase)) {
      const relative = path.posix.relative("/" + githubBase, "/" + filePath);
      if (!relative || isOutside(relative, "/", path.posix.isAbsolute)) continue;
      filePathBase = relative;
    } else {
      filePathBase = customRelativePath(filePath, baseDir);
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
      const isMarkdown = rsc.type === "markdown";
      if (isMarkdown && ((stat === "A" && headText === "") || (stat === "D" && baseText === ""))) {
        results.push({ status: stat, source: rsc.name, slug, fields: { slug } });
        continue;
      }
      if (stat === "M" && baseText === "" && headText === "") continue;
      const isYaml = rsc.type === "yaml";
      const headRecs = await parse(headText, rsc.type, slug, isYaml || (stat === "M" && isMarkdown));
      const baseRecs = await parse(baseText, rsc.type, slug, isYaml && stat === "D");

      if (stat === "A") headRecs.forEach((rec) => emit("A", rec, rsc, undefined, false, headText === ""));
      if (stat === "D") baseRecs.forEach((rec) => emit("D", rec, rsc, undefined, false, baseText === ""));
      if (stat === "M") {
        const becameEmpty = isMarkdown && headText === "" && baseText !== "";
        // The Markdown parser leaves the body outside the parsed fields.
        const sameBody = !isMarkdown || headText === baseText;
        processModified(headRecs, baseRecs, rsc, becameEmpty, headText === "", sameBody);
      }
    }
  }

  return results;

  /* ===== local fns ============================================= */

  function buildFields(rec: any, rsc: ResolvedSourceConfig, runCustomIndexers = true) {
    const out: Record<string, unknown> = {};
    const source = config.sources[rsc.name];
    const omitted = new Set(Object.keys(source.customIndex ?? {}).filter((key) =>
      !customIndexers[`${rsc.name}.${key}`]
    ));

    for (const key of Object.keys(rsc.indexes ?? {})) {
      const customKey = `${rsc.name}.${key}`;
      const customFn = runCustomIndexers ? customIndexers[customKey] : undefined;
      const dot = key.indexOf(".");
      const isRelatedField = dot !== -1 && Object.hasOwn(rsc.relations ?? {}, key.slice(0, dot));
      if (isRelatedField && !customFn) continue;
      const values = isRelatedField ? [] : resolveField(rec, key);

      if (customFn) {
        const customValue = customFn(rec);
        if (values.length) {
          const items = Array.isArray(customValue) ? customValue.flat(Infinity) : [customValue];
          out[key] = [...new Set([...values, ...items.filter((item) => item != null).map(String)])];
        } else {
          out[key] = customValue ?? [];
        }
      } else {
        // index / relation localKey
        if (!omitted.has(key) || values.length) out[key] = values;
      }
    }

    // Preserve fields used by configured relation indexes on other sources.
    // These values are needed to remove stale relation index entries and to
    // rebuild the affected entries when a related record changes.
    for (const indexedSource of resolved) {
      for (const [relationKey, rel] of Object.entries(indexedSource.relations ?? {})) {
        if (isThroughRelation(rel) && rel.through === rsc.name && rel.throughLocalKey !== "slug") {
          if (!omitted.has(rel.throughLocalKey) && !Object.hasOwn(out, rel.throughLocalKey)) {
            out[rel.throughLocalKey] = resolveField(rec, rel.throughLocalKey);
          }
        }

        if (rel.to !== rsc.name) continue;
        const prefix = `${relationKey}.`;
        for (const indexedField of Object.keys(indexedSource.indexes ?? {})) {
          if (!indexedField.startsWith(prefix)) continue;
          const field = indexedField.slice(prefix.length);
          if (!omitted.has(field) && !Object.hasOwn(out, field)) out[field] = resolveField(rec, field);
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
    becameEmpty = false,
    emptyHead = false,
    sameBody = true
  ) {
    const fields = buildFields(rec, rsc, !emptyHead);
    const oldFields = oldRec ? buildFields(oldRec, rsc) : undefined;

    if (oldFields) {
      for (const key of Object.keys(config.sources[rsc.name].customIndex ?? {})) {
        if (customIndexers[`${rsc.name}.${key}`]) continue;
        if (Object.hasOwn(oldFields, key)) fields[key] ??= [];
        if (Object.hasOwn(fields, key)) oldFields[key] ??= [];
      }
    }

    if (
      status === "M" &&
      oldRec &&
      !becameEmpty &&
      (compareArticles.has(rsc.name)
        ? sameBody && sameArticle(rec, oldRec) && sameArticle(fields, oldFields)
        : JSON.stringify(fields) === JSON.stringify(oldFields))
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
    becameEmpty: boolean,
    emptyHead: boolean,
    sameBody: boolean
  ) {
    const hm = new Map(head.map((r) => [r.slug, r]));
    const bm = new Map(base.map((r) => [r.slug, r]));

    for (const s of hm.keys()) if (!bm.has(s)) emit("A", hm.get(s), rsc, undefined, false, emptyHead);
    for (const s of bm.keys()) if (!hm.has(s)) emit("D", bm.get(s), rsc);
    for (const s of hm.keys())
      if (bm.has(s)) emit("M", hm.get(s), rsc, bm.get(s), becameEmpty, emptyHead, sameBody);
  }
}
