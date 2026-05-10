import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { openDb, buildIndex, keywordSearch, listSessions, pathsMatchingFilter } from "../src/db.ts";

async function fixtureVault(): Promise<{ vault: string; cleanup: () => Promise<void> }> {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "vault-"));
  await fs.mkdir(path.join(vault, "knowledge", "extracted-sessions"), { recursive: true });
  await fs.writeFile(
    path.join(vault, "knowledge", "extracted-sessions", "auth.md"),
    `---\nproject: setlife/api\naccount: setlife\ndate: 2026-04-30\nsession_id: abc\n---\n\n# Issue #8482 auth refactor\n\n## Decisiones\n- Use bcrypt.\n\n## Tags\nauth, bcrypt, fedimint\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(vault, "knowledge", "extracted-sessions", "psbt.md"),
    `---\nproject: nunchuk/desktop\naccount: personal\ndate: 2026-03-15\n---\n\n# PSBT signing flow\n\nHardware wallet acts as Signer-only.\n\n## Tags\npsbt, signing\n`,
    "utf8",
  );
  return { vault, cleanup: () => fs.rm(vault, { recursive: true, force: true }) };
}

test("buildIndex parses frontmatter and tags", async () => {
  const { vault, cleanup } = await fixtureVault();
  try {
    const db = openDb(":memory:");
    const stats = await buildIndex(db, vault);
    assert.equal(stats.scanned, 2);
    assert.equal(stats.upserted, 2);
    const rows = listSessions(db, {});
    assert.equal(rows.length, 2);
    const auth = rows.find((r) => r.title?.includes("8482"))!;
    assert.equal(auth.account, "setlife");
    assert.deepEqual(auth.tags.sort(), ["auth", "bcrypt", "fedimint"]);
  } finally { await cleanup(); }
});

test("keywordSearch finds '#8482' (sanitizer strips '#')", async () => {
  const { vault, cleanup } = await fixtureVault();
  try {
    const db = openDb(":memory:");
    await buildIndex(db, vault);
    const hits = keywordSearch(db, "#8482", {}, 5);
    assert.ok(hits.length > 0, "should match the bcrypt note");
    assert.match(hits[0].path, /auth\.md$/);
  } finally { await cleanup(); }
});

test("keywordSearch respects project filter", async () => {
  const { vault, cleanup } = await fixtureVault();
  try {
    const db = openDb(":memory:");
    await buildIndex(db, vault);
    const hits = keywordSearch(db, "signing", { project: "setlife" }, 5);
    assert.equal(hits.length, 0, "psbt note shouldn't match the setlife filter");
  } finally { await cleanup(); }
});

test("pathsMatchingFilter returns empty set for empty filter", async () => {
  const { vault, cleanup } = await fixtureVault();
  try {
    const db = openDb(":memory:");
    await buildIndex(db, vault);
    const empty = pathsMatchingFilter(db, {});
    assert.equal(empty.size, 0, "no filter should not trigger a full scan");
    const filtered = pathsMatchingFilter(db, { account: "setlife" });
    assert.equal(filtered.size, 1);
  } finally { await cleanup(); }
});

test("listSessions filters by date range", async () => {
  const { vault, cleanup } = await fixtureVault();
  try {
    const db = openDb(":memory:");
    await buildIndex(db, vault);
    const recent = listSessions(db, { since: "2026-04-01" });
    assert.equal(recent.length, 1);
    assert.equal(recent[0].account, "setlife");
  } finally { await cleanup(); }
});
