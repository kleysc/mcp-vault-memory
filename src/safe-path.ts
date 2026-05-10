import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Validate a name that will be joined onto a vault directory. Throws on
 * traversal, absolute paths, slashes, NUL bytes, or empty input.
 *
 * Slashes are rejected (not collapsed) so that `foo/bar` and `foo_bar` cannot
 * silently collide.
 */
export function safeProjectName(p: unknown): string {
  if (typeof p !== "string") throw new Error(`project must be a string, got ${typeof p}`);
  const trimmed = p.trim();
  if (!trimmed) throw new Error("project name is empty");
  if (trimmed.includes("\0")) throw new Error("project name contains NUL");
  if (path.isAbsolute(trimmed)) throw new Error(`project name must not be absolute: ${trimmed}`);
  if (/[\\/]/.test(trimmed)) {
    throw new Error(`project name must not contain slashes: ${trimmed}`);
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error(`project name reserved: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Confirm that `child` resolves inside `parent`, after following symlinks on
 * both sides. Use after building any path with user/LLM-controlled segments.
 *
 * Handles the case where `child` does not yet exist by walking up to the
 * nearest existing ancestor and confirming *it* is within parent.
 */
export async function assertWithin(parent: string, child: string): Promise<void> {
  const realParent = await safeRealpath(parent);
  if (!realParent) throw new Error(`parent does not exist: ${parent}`);

  const realChild = await safeRealpath(child);
  if (realChild) {
    if (!isInside(realParent, realChild)) {
      throw new Error(`path escapes parent: ${child} not under ${parent}`);
    }
    return;
  }

  // child not yet on disk — check the closest existing ancestor.
  let ancestor = path.resolve(child);
  while (ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
    const realAncestor = await safeRealpath(ancestor);
    if (realAncestor) {
      if (!isInside(realParent, realAncestor)) {
        throw new Error(`path escapes parent: ${child} not under ${parent}`);
      }
      return;
    }
  }
  throw new Error(`could not resolve any ancestor of ${child}`);
}

async function safeRealpath(p: string): Promise<string | null> {
  try { return await fs.realpath(p); } catch { return null; }
}

function isInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const sep = path.sep;
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}
