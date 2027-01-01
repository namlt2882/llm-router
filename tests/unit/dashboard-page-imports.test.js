/**
 * /dashboard/usage?tab=concurrency crashed the whole page with "This page
 * couldn't load": page.js renders <CardSkeleton /> as the Suspense fallback
 * but never imported it (the Concurrency tab commit added the element and
 * missed the import). The webpack build did not fail — it emitted the chunk
 * with a free `CardSkeleton` identifier, so the browser threw ReferenceError
 * the moment the concurrency tab rendered.
 *
 * The same scan found /dashboard/combos rendering <Link> without ever
 * importing next/link (it only renders once the System One router is not
 * ready).
 *
 * Because these are "use client" Next.js pages we cannot import them in
 * Vitest; we verify their source declares every JSX component they use.
 */

import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const PAGES = [
  "src/app/(dashboard)/dashboard/usage/page.js",
  "src/app/(dashboard)/dashboard/combos/page.js",
];

function parseImports(src) {
  const imports = new Set();
  for (const m of src.matchAll(/import\s+([\s\S]*?)\s+from\s+["']/g)) {
    const clause = m[1];
    const braces = clause.match(/\{([^}]*)\}/);
    if (braces) {
      for (const spec of braces[1].split(",")) {
        const part = spec.trim();
        if (!part) continue;
        const asMatch = part.match(/^(\w+)(?:\s+as\s+(\w+))?$/);
        if (asMatch) imports.add(asMatch[2] || asMatch[1]);
      }
    }
    const beforeBrace = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
    const defaultWord = beforeBrace.match(/^\*\s+as\s+(\w+)$/)?.[1] || beforeBrace.match(/^(\w+)$/)?.[1];
    if (defaultWord) imports.add(defaultWord);
  }
  return imports;
}

function localBindings(src) {
  const names = new Set();
  for (const m of src.matchAll(/(?:function|const|let|var|class)\s+(\w+)/g)) names.add(m[1]);
  return names;
}

describe.each(PAGES)("dashboard page imports — %s", (rel) => {
  const src = fs.readFileSync(path.resolve("..", rel), "utf-8");
  const imports = parseImports(src);

  it("every JSX component identifier used in the page is imported or declared locally", () => {
    const declared = localBindings(src);
    const used = new Set();
    // Strip template literals so text like "<API_KEY_FROM_DASHBOARD>" is not
    // mistaken for a JSX element.
    const stripped = src.replace(/`[^`]*`/g, "` `");
    for (const m of stripped.matchAll(/<([A-Z]\w*)[\s/>]/g)) used.add(m[1]);
    const missing = [...used].filter((name) => !imports.has(name) && !declared.has(name));
    expect(missing).toEqual([]);
  });
});

describe("card skeleton import", () => {
  const usageSrc = fs.readFileSync(path.resolve("..", PAGES[0]), "utf-8");
  it("usage page imports CardSkeleton for the concurrency Suspense fallback", () => {
    expect(usageSrc).toMatch(/<CardSkeleton\s*\/>/);
    expect(parseImports(usageSrc).has("CardSkeleton")).toBe(true);
  });

  const combosSrc = fs.readFileSync(path.resolve("..", PAGES[1]), "utf-8");
  it("combos page imports next/link for the Configure link", () => {
    expect(combosSrc).toMatch(/<Link[\s>]/);
    expect(parseImports(combosSrc).has("Link")).toBe(true);
  });
});
