import { prisma } from "@/lib/db/prisma";

/**
 * Below this there is no room to say anything meaningful about an entry, so it
 * is named in the omission notice instead of being rendered as a stub.
 */
const MIN_ENTRY_CHARS = 60;

/**
 * Build a deterministic skills block to be appended to every agent's
 * system prompt. Skills are user-authored markdown instructions that
 * apply across the multi-agent loop (e.g. "Prefer mechanism-first
 * hypotheses", "Cite UK English spellings", "Avoid drug discovery
 * directions for this project").
 *
 * Returns an empty string when no skills are active so the prompt stays
 * lean for runs without skills configured.
 *
 * Everything below the `rows.length === 0` check exists because the previous
 * budget loop could emit the header
 *
 *     "The user has enabled the following research skills for this run. Honor them."
 *
 * followed by nothing at all. A single skill whose body exceeded `maxChars`
 * left `items` empty, and every agent's system prompt then asserted that
 * user-authored constraints were being honoured while carrying none of them.
 * The `break` compounded it: one oversized skill also discarded every later
 * skill that would have fitted. A run whose user said "avoid drug-discovery
 * directions" could spend its whole budget doing exactly that, and no record
 * anywhere — prompt, event, or task row — would show the instruction had been
 * dropped.
 *
 * The rules now: a skill that does not fit is degraded to its name and
 * description (which is the constraint's identity, and the part worth the
 * bytes) rather than deleted; a skill with no room left is named in an explicit
 * notice; and the header is never emitted over an empty list.
 */
export async function buildSkillsBlock(runId: string, maxChars = 6000): Promise<string> {
  const rows = await prisma.runSkill.findMany({
    where: { runId, enabled: true },
    include: { skill: true },
    orderBy: [{ skill: { scope: "asc" } }, { skill: { createdAt: "asc" } }],
  });
  if (rows.length === 0) return "";

  const noticeReserve = Math.min(320, Math.floor(maxChars / 4));
  const bodyBudget = Math.max(0, maxChars - noticeReserve);

  const items: string[] = [];
  const droppedNames: string[] = [];
  let bodiesOmitted = 0;
  let used = 0;

  for (const r of rows) {
    const s = r.skill;
    const full = `### ${s.name}\n_${s.description}_\n${s.body}`;
    const header = `### ${s.name}\n_${s.description}_\n[body omitted — ${s.body.length} chars did not fit the skills budget; ask the user before acting against this skill]`;
    const room = bodyBudget - used;

    if (full.length <= room) {
      items.push(full);
      used += full.length + 2;
      continue;
    }
    if (header.length <= room && room >= MIN_ENTRY_CHARS) {
      items.push(header);
      used += header.length + 2;
      bodiesOmitted++;
      continue;
    }
    droppedNames.push(s.name);
  }

  // Every enabled skill was too large even to name. Saying so is the only
  // honest output; the header alone would claim compliance with a list the
  // model cannot see.
  if (items.length === 0) {
    return [
      "<skills>",
      `The user enabled ${rows.length} research skill(s) for this run, and NONE of them fit this prompt's budget: ${rows
        .map((r) => r.skill.name)
        .join("; ")}. You are NOT operating under those instructions. Do not claim to have honored them.`,
      "</skills>",
    ].join("\n\n");
  }

  const parts = [
    "<skills>",
    "The user has enabled the following research skills for this run. Honor them.",
    ...items,
  ];
  if (bodiesOmitted > 0 || droppedNames.length > 0) {
    parts.push(
      `INCOMPLETE: ${bodiesOmitted} skill(s) appear above by name only (body dropped for space)` +
        (droppedNames.length ? `, and ${droppedNames.length} were dropped entirely: ${droppedNames.join("; ")}` : "") +
        `. Treat this list as partial, not as the user's full instruction set.`,
    );
  }
  parts.push("</skills>");
  return parts.join("\n\n");
}

/**
 * Build a "recent user follow-up instructions" block from durable memory.
 * Every agent should surface this so mid-run messages affect downstream work.
 *
 * Two silent drops fixed here, both the same shape as buildSkillsBlock's:
 * the `<user_followups>` header was emitted over an empty list when the newest
 * instruction alone exceeded `maxChars`, and the `take: 8` / char-budget cut
 * was invisible — a user who sent ten mid-run instructions had two of them
 * dropped with nothing said. Instructions are also rendered oldest-first now:
 * the query orders newest-first to select the most recent eight, and printing
 * that order made a superseded instruction read as the operative one.
 */
export async function buildUserInstructionsBlock(runId: string, maxChars = 2000): Promise<string> {
  const RECENT_LIMIT = 8;
  const [memories, totalCount] = await Promise.all([
    prisma.agentMemory.findMany({
      where: { runId, memoryType: "user_instruction" },
      orderBy: { createdAt: "desc" },
      take: RECENT_LIMIT,
    }),
    prisma.agentMemory.count({ where: { runId, memoryType: "user_instruction" } }),
  ]);
  if (memories.length === 0) return "";

  const noticeReserve = Math.min(200, Math.floor(maxChars / 4));
  const bodyBudget = Math.max(0, maxChars - noticeReserve);

  // Oldest-first, so the last line the model reads is the most recent
  // instruction rather than the most recent one it happens to have room for.
  const chronological = [...memories].reverse();
  const items: string[] = [];
  let dropped = 0;
  let used = 0;

  for (const m of chronological) {
    const line = `- ${m.content}`;
    const room = bodyBudget - used;
    if (line.length <= room) {
      items.push(line);
      used += line.length + 1;
      continue;
    }
    if (room >= MIN_ENTRY_CHARS) {
      const cut = `${line.slice(0, room - 14)} … [truncated]`;
      items.push(cut);
      used += cut.length + 1;
      continue;
    }
    dropped++;
  }

  const notShown = totalCount - memories.length + dropped;
  if (items.length === 0) {
    return [
      "<user_followups>",
      `The user sent ${totalCount} follow-up instruction(s) for this run and none fit this prompt's budget. You are NOT operating under them; do not claim to have followed them.`,
      "</user_followups>",
    ].join("\n");
  }

  const parts = ["<user_followups>", "Recent follow-up instructions from the user, oldest first:", ...items];
  if (notShown > 0) {
    parts.push(
      `(${notShown} earlier or oversized instruction(s) are NOT shown above. This list is partial.)`,
    );
  }
  parts.push("</user_followups>");
  return parts.join("\n");
}

/**
 * Compose a base agent system prompt with the run-level skills block and
 * recent user-followups block.
 */
export async function composeSystem(base: string, runId: string): Promise<string> {
  const [skills, followups] = await Promise.all([
    buildSkillsBlock(runId),
    buildUserInstructionsBlock(runId),
  ]);
  return [base, skills, followups].filter(Boolean).join("\n\n");
}
