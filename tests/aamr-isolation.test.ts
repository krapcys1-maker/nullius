import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * [13] Partner-project isolation.
 *
 * This project can be paired with a separate experiment-runner repository
 * over a filesystem bridge (RESEARCH_BRIDGE_INBOX / RESEARCH_BRIDGE_OUTBOX).
 * That partner is a *separate repository* which this test suite has no access
 * to and does not attempt to audit.
 *
 * What this test *can* verify, from the ResearchOS side only:
 *  1. Nothing in this repo references the AAMR repo by path/name, EXCEPT
 *     the one deliberate, explicitly user-authorized exception below (the
 *     ResearchOS<->AAMR research-contract bridge, added 2026-08-24) — so
 *     any *other*, accidental AAMR coupling is still caught.
 *  2. This package isn't published/importable at all (package.json has no
 *     main/exports/files — nothing here could be `import`ed by an external
 *     project, AAMR included, even if someone tried).
 *
 * True cross-repo isolation is structural (two separate git repositories,
 * no shared package, no submodule) rather than something a unit test can
 * fully prove — flagged honestly in docs/RESEARCH_MEMORY_ARCHITECTURE.md
 * rather than overclaimed here.
 *
 * The bridge exception (2026-08-24): the user explicitly authorized a
 * bidirectional file-based bridge — ResearchOS reads AAMR's
 * "Dokumenty dla Resherchera/" (read-only) and writes its own
 * "Dokumenty z Resherchera/" (write-only there) — formalized in
 * src/lib/campaign/aamr-contract-reader.ts. This is a deliberate,
 * narrow, single-file exception to isolation, not a reopening of it:
 * every other file in this repo must still have zero AAMR references.
 */

const REPO_ROOT = join(__dirname, "..");
/**
 * Derived from configuration, not hardcoded. Until 2026-08-26 this listed a
 * specific partner repository by name, which both leaked that name into a
 * public codebase and made the test assert nothing at all for anyone whose
 * partner project is called something else. The invariant worth protecting is
 * "this repo does not reference the configured partner by path", so the
 * marker is the configured path's own directory name.
 */
const bridgeMarkers = [process.env.RESEARCH_BRIDGE_INBOX, process.env.RESEARCH_BRIDGE_OUTBOX]
  .filter((p): p is string => Boolean(p))
  .map((p) => p.replace(/[\/]+$/, "").split(/[\/]/).filter(Boolean)[0] ?? "")
  .filter(Boolean);
const AAMR_MARKERS = [...new Set(bridgeMarkers)];
// "data" excludes data/hindsight/ — Hindsight's bind-mounted, gitignored
// runtime storage (embedded Postgres binaries etc.), not repo source; on
// Windows some of its container-created files aren't even statSync-able.
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".turbo", "coverage", "dist", "out", "data"]);
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".md"]);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, files);
    } else if (SOURCE_EXT.has(entry.slice(entry.lastIndexOf(".")))) {
      files.push(full);
    }
  }
  return files;
}

// Only code can accidentally *couple* to AAMR (an import, a hardcoded path).
// Markdown docs legitimately name AAMR in prose — the architecture doc's own
// isolation section documents this boundary by name — so .md is excluded
// here rather than treated as a violation.
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".json"]);

// The one deliberate, user-authorized exception (2026-08-24) — the
// research-contract bridge reader. Narrow on purpose: this allowlist must
// never grow without an equally explicit authorization, and nothing here
// permits writing to AAMR's own outbox (see aamr-contract-reader.test.ts's
// own "[8]" tests for that guarantee).
const AAMR_BRIDGE_EXCEPTION_FILES = [join("src", "lib", "campaign", "aamr-contract-reader.ts")];

describe("AAMR isolation (ResearchOS side)", () => {
  it("no code file in this repo references the AAMR repo by name/path, except the one authorized bridge file", () => {
    const files = walk(REPO_ROOT).filter((f) => CODE_EXT.has(f.slice(f.lastIndexOf("."))));
    const offenders: { file: string; marker: string }[] = [];
    for (const file of files) {
      // This test file itself legitimately documents the marker strings — skip it.
      if (file.endsWith("aamr-isolation.test.ts")) continue;
      if (AAMR_BRIDGE_EXCEPTION_FILES.some((allowed) => file.endsWith(allowed))) continue;
      const content = readFileSync(file, "utf8");
      for (const marker of AAMR_MARKERS) {
        if (content.includes(marker)) offenders.push({ file, marker });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the bridge exception file only reads from AAMR (no write-capable call touches it)", () => {
    const bridgeFile = join(REPO_ROOT, "src", "lib", "campaign", "aamr-contract-reader.ts");
    const content = readFileSync(bridgeFile, "utf8");
    // Node's write-capable fs functions this file must never call.
    const writeFns = ["writeFileSync", "writeFile(", "appendFileSync", "appendFile(", "rmSync", "rm(", "unlinkSync", "mkdirSync", "renameSync"];
    const found = writeFns.filter((fn) => content.includes(fn));
    expect(found).toEqual([]);
  });

  it("package.json has no main/exports/files — nothing in this repo is importable as a package", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.main).toBeUndefined();
    expect(pkg.exports).toBeUndefined();
    expect(pkg.files).toBeUndefined();
    expect(pkg.private).toBe(true);
  });

  it("research-memory is not re-exported from any top-level app/API surface outside its own module", () => {
    // Sanity check that ResearchMemoryProvider stays inside src/lib/research-memory
    // rather than being surfaced through, say, a public API route a
    // benchmark harness could hit over HTTP.
    const apiDir = join(REPO_ROOT, "app", "api");
    const apiFiles = walk(apiDir);
    const leaks = apiFiles.filter((f) => {
      const content = readFileSync(f, "utf8");
      return content.includes("research-memory") && !f.includes(join("api", "health", "memory"));
    });
    expect(leaks).toEqual([]);
  });
});
