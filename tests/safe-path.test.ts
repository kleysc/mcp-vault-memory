import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { safeProjectName, assertWithin } from "../src/safe-path.ts";

test("safeProjectName accepts plain names", () => {
  assert.equal(safeProjectName("foo"), "foo");
  assert.equal(safeProjectName("nunchuk-desktop"), "nunchuk-desktop");
  assert.equal(safeProjectName("  trimmed  "), "trimmed");
  assert.equal(safeProjectName("with.dots"), "with.dots");
  assert.equal(safeProjectName("under_score"), "under_score");
});

test("safeProjectName rejects traversal", () => {
  assert.throws(() => safeProjectName(".."), /traversal|reserved/);
  assert.throws(() => safeProjectName("../etc"), /slashes/);
  assert.throws(() => safeProjectName("../../../etc/passwd"), /slashes/);
});

test("safeProjectName rejects absolute paths", () => {
  assert.throws(() => safeProjectName("/etc/passwd"), /absolute|slashes/);
  assert.throws(() => safeProjectName("/foo"), /absolute|slashes/);
});

test("safeProjectName rejects slashes", () => {
  assert.throws(() => safeProjectName("foo/bar"), /slashes/);
  assert.throws(() => safeProjectName("foo\\bar"), /slashes/);
});

test("safeProjectName rejects empty / NUL / non-string", () => {
  assert.throws(() => safeProjectName(""), /empty/);
  assert.throws(() => safeProjectName("   "), /empty/);
  assert.throws(() => safeProjectName("foo\0bar"), /NUL/);
  assert.throws(() => safeProjectName(123 as unknown), /string/);
  assert.throws(() => safeProjectName(undefined as unknown), /string/);
  assert.throws(() => safeProjectName(null as unknown), /string/);
});

test("safeProjectName rejects . and ..", () => {
  assert.throws(() => safeProjectName("."), /reserved/);
  assert.throws(() => safeProjectName(".."), /reserved/);
});

test("assertWithin allows children inside parent", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-"));
  try {
    const child = path.join(tmp, "a", "b");
    await fs.mkdir(child, { recursive: true });
    await assertWithin(tmp, child); // does not throw
    await assertWithin(tmp, path.join(tmp, "future-file.md")); // non-existent inside
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("assertWithin rejects parent != child entirely outside", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-"));
  try {
    await assert.rejects(() => assertWithin(tmp, "/etc"), /escapes/);
    await assert.rejects(() => assertWithin(tmp, path.join(tmp, "..")), /escapes/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("assertWithin follows symlinks (escape via link rejected)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "safe-path-"));
  try {
    const linkInside = path.join(tmp, "link-out");
    await fs.symlink("/etc", linkInside);
    await assert.rejects(() => assertWithin(tmp, linkInside), /escapes/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
