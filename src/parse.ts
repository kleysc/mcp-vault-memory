export type FrontMatter = Record<string, string>;

export type ParsedNote = {
  frontmatter: FrontMatter;
  body: string;
  tags: string[];
};

export function parseMarkdown(raw: string): ParsedNote {
  const fm: FrontMatter = {};
  let body = raw;

  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m) {
    body = raw.slice(m[0].length);
    for (const line of m[1].split("\n")) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      if (key) fm[key] = val;
    }
  }

  const tags = extractTags(body);
  return { frontmatter: fm, body, tags };
}

function extractTags(body: string): string[] {
  const idx = body.search(/^##\s+Tags\b/im);
  if (idx === -1) return [];
  const after = body.slice(idx).split("\n").slice(1);
  const collected: string[] = [];
  for (const line of after) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (collected.length) break;
      continue;
    }
    if (/^#{1,6}\s/.test(trimmed) || trimmed === "---") break;
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      collected.push(trimmed.slice(2).trim());
    } else {
      for (const t of trimmed.split(",")) {
        const v = t.trim();
        if (v) collected.push(v);
      }
    }
  }
  return [...new Set(collected.map((t) => t.toLowerCase()).filter(Boolean))];
}
