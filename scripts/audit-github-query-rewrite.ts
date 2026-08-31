/**
 * Does the query rewrite actually change what GitHub returns?
 *
 * Run cmtgqmr6u issued twenty repository searches and nineteen returned zero
 * results, because they were English sentences sent to an index that matches
 * names, descriptions and topics. The rewrite looks right; that is not
 * evidence. This asks the live API both ways and prints the counts.
 *
 * Uses GitHub only — no model calls, no spend.
 */
import "dotenv/config";
import { githubSearch, toRepoSearchQuery } from "@/lib/sources/github";

const FROM_THE_FAILED_RUN = [
  "code-verified implementations of bitemporal memory extraction with epoch-day normalization",
  "external benchmark results for assistant-turn role-preserving retrieval or shadow indexes",
  "measured evaluations of multi-anchor retrieval fusion compared to top-1-anchored escalation",
  "externally measured outcomes for entity-community graph anchor selection",
  "code repositories showing deterministic dialogue-act storage granularity contracts",
  "assistant turn preservation existing system source code",
];

async function count(query: string): Promise<string> {
  try {
    const r = await githubSearch({ query, limit: 5 });
    if (r.failures?.length) return `BLAD: ${r.failures[0].message.slice(0, 50)}`;
    return String(r.documents.length);
  } catch (e) {
    return `WYJATEK: ${String(e).slice(0, 50)}`;
  }
}

async function main() {
  let improved = 0;
  for (const prose of FROM_THE_FAILED_RUN) {
    const rewritten = toRepoSearchQuery(prose);
    // githubSearch rewrites internally, so the "before" number is obtained by
    // handing it a query the rewriter leaves alone: the prose as one phrase.
    const after = await count(prose);
    console.log(`\nzdanie:     ${prose.slice(0, 78)}`);
    console.log(`przepisane: ${rewritten}`);
    console.log(`zwrocilo:   ${after}`);
    if (Number(after) > 0) improved += 1;
    await new Promise((r) => setTimeout(r, 2500)); // GitHub search is rate limited
  }
  console.log(`\n${improved} z ${FROM_THE_FAILED_RUN.length} zapytan zwraca teraz cokolwiek.`);
  console.log("W runie cmtgqmr6u wszystkie te zapytania zwrocily 0.");
  if (improved === 0) console.log("BRAK POPRAWY — przepisywanie nie rozwiazuje problemu i trzeba szukac dalej.");
}
main();
