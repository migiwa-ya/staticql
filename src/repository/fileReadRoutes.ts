import type { StorageRepository } from "./StorageRepository.js";

// Unregistered repositories are treated as opaque read targets.
export const fileReadRoutes = new WeakMap<
  StorageRepository,
  (path: string) => StorageRepository | undefined
>();

export function fileReadTarget(
  repository: StorageRepository,
  path: string
): StorageRepository | undefined {
  const route = fileReadRoutes.get(repository);
  if (!route) return repository;

  const target = route(path);
  return target && fileReadTarget(target, path);
}
