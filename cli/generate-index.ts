#!/usr/bin/env node

import path from "path";
import { existsSync, rmSync, readFileSync, promises as fsPromises } from "fs";
import { createReadStream, createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { createGzip } from "zlib";
import { defineStaticQL } from "../src/index.js";
import { FsRepository } from "../src/repository/FsRepository.js";
import { StaticQL, StaticQLConfig } from "../src/StaticQL.js";
import { DiffEntry, Indexer } from "../src/Indexer.js";
import { ConsoleLogger } from "../src/logger/ConsoleLogger.js";

const logger = new ConsoleLogger("info");

/**
 * Main CLI entry point.
 */
async function run() {
  const { config, outputDir, isIncremental, diffFilePath, gzip, manifest } =
    await getArgs();
  const staticql: StaticQL = init(config, outputDir, isIncremental);

  let touched: string[] = [];
  if (isIncremental && diffFilePath) {
    touched = await runIncremental(staticql, diffFilePath);
  } else {
    await runFull(staticql);
  }

  const indexDir = path.resolve(outputDir, Indexer.indexPrefix);

  if (gzip) {
    await generateGzipFiles(indexDir);
  } else if (touched.length) {
    await removeGzipFiles(
      touched.map((file) => path.resolve(outputDir, file + ".gz")),
      indexDir
    );
  }

  if (manifest) {
    await generateManifest(indexDir, outputDir);
  }
}

run();

/**
 * Parses CLI arguments and loads the JSON config file.
 */
function getArgs() {
  const args = process.argv.slice(2);
  let [configPath, outputDir] = args;
  const isIncremental = args.includes("--incremental");
  const noGzip = args.includes("--no-gzip");
  const diffFilePathArg = args.find((a) => a.startsWith("--diff-file="));
  const diffFilePath = diffFilePathArg ? diffFilePathArg.split("=")[1] : null;

  if (!configPath || !outputDir) {
    console.error(
      "Error: Expected at least 2 arguments: <config_file> <output_dir>"
    );
    process.exit(1);
  }

  configPath = path.resolve(process.cwd(), configPath);

  if (isIncremental && !diffFilePath) {
    console.error(
      "Error: --incremental requires --diff-file=path/to/diff.json"
    );
    process.exit(1);
  }

  const raw = readFileSync(configPath, "utf-8");
  const config = JSON.parse(raw);

  const manifest = args.includes("--manifest");

  return { config, outputDir, isIncremental, diffFilePath, gzip: !noGzip, manifest };
}

/**
 * Initializes the StaticQL instance with a file system repository.
 *
 * @param config - Parsed StaticQLConfig object
 * @param outputDir - Output directory for index files
 * @param isIncremental - If true, skip cleanup of existing index files
 * @returns StaticQL instance
 */
function init(
  config: StaticQLConfig,
  outputDir: string,
  isIncremental: boolean
) {
  try {
    const staticql = defineStaticQL(config)({
      repository: new FsRepository(outputDir),
    });

    // Clean up previous indexes if not in incremental mode
    if (!isIncremental) {
      const indexDir = path.resolve(outputDir, Indexer.indexPrefix);
      if (existsSync(indexDir)) {
        rmSync(indexDir, { recursive: true, force: true });
      }
    }

    return staticql;
  } catch (err) {
    console.error("Failed to load StaticQL config.");
    console.error(err);
    process.exit(1);
  }
}

/**
 * Executes full index generation.
 */
async function runFull(staticql: StaticQL) {
  try {
    logger.info("Generating full indexes...");
    await staticql.saveIndexes();
    logger.info("Index generation completed.");
  } catch (err) {
    logger.warn("An error occurred during full index generation.");
    logger.warn(err);
    process.exit(1);
  }
}

/**
 * Executes incremental index updates using a diff file.
 *
 * @param staticql - StaticQL instance
 * @param diffFilePath - Path to diff JSON file
 */
async function runIncremental(staticql: StaticQL, diffFilePath: string) {
  let diffEntries: DiffEntry[];

  try {
    const diffJson = readFileSync(path.resolve(diffFilePath), "utf-8");
    diffEntries = JSON.parse(diffJson);
  } catch (e) {
    logger.warn("Failed to read diff file:", diffFilePath);
    process.exit(1);
  }

  try {
    logger.info("Running incremental index update...");
    const touched = await staticql.getIndexer().updateIndexesForFiles(diffEntries);
    logger.info("Incremental index update completed.");
    return touched;
  } catch (err) {
    logger.warn("An error occurred during incremental indexing.");
    logger.warn(err);
    process.exit(1);
  }
}

/**
 * Recursively walks a directory and returns all file paths.
 */
async function walkDir(dir: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await fsPromises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkDir(full)));
    } else {
      files.push(full);
    }
  }
  return files;
}

async function removeGzipFiles(files: string[], indexDir: string) {
  const directories = new Set<string>();
  for (const file of files) {
    await fsPromises.rm(file, { force: true });
    for (let dir = path.dirname(file); dir.startsWith(indexDir + path.sep); dir = path.dirname(dir)) {
      directories.add(dir);
    }
  }
  if (files.length) directories.add(indexDir);

  for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
    try {
      await fsPromises.rmdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
}

/**
 * Generates .gz files for all index files in the given directory.
 */
async function generateGzipFiles(indexDir: string) {
  if (!existsSync(indexDir)) return;

  logger.info("Generating gzip files...");
  const files = await walkDir(indexDir);
  const targets = files.filter((file) => file.endsWith(".jsonl"));
  const originals = new Set(targets);
  await removeGzipFiles(
    files.filter((file) => file.endsWith(".jsonl.gz") && !originals.has(file.slice(0, -3))),
    indexDir
  );

  await Promise.all(
    targets.map(async (filePath) => {
      const gzPath = filePath + ".gz";
      await pipeline(
        createReadStream(filePath),
        createGzip(),
        createWriteStream(gzPath)
      );
    })
  );

  logger.info(`Generated ${targets.length} gzip files.`);
}

/**
 * Generates a manifest JSON file listing all index file paths (relative to outputDir).
 * This can be used for prefetching or cache warming.
 */
async function generateManifest(indexDir: string, outputDir: string) {
  if (!existsSync(indexDir)) return;

  logger.info("Generating manifest...");
  const files = await walkDir(indexDir);
  const relativePaths = files
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".gz"))
    .map((f) => path.relative(path.resolve(outputDir), f));

  const manifestPath = path.resolve(outputDir, "staticql-manifest.json");
  await fsPromises.writeFile(manifestPath, JSON.stringify(relativePaths, null, 2));
  logger.info(`Manifest written: ${manifestPath} (${relativePaths.length} files)`);
}
