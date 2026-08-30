import { prisma } from "@/lib/db/prisma";
import { HttpError, notFound, forbidden, badRequest } from "@/lib/auth/errors";

export interface SkillInput {
  name: string;
  description: string;
  body: string;
  scope?: "global" | "project";
  projectId?: string | null;
}

/**
 * `[\w\- .]` includes the space, so this alone accepts "  " — two spaces are a
 * valid 2-character name by this pattern. Both write paths then store
 * `name.trim()`, i.e. the empty string. That matters downstream: when a skill
 * body does not fit the prompt budget, `buildSkillsBlock` degrades the entry to
 * its NAME and description, and names every fully-dropped skill in its
 * "NONE of them fit" notice. A nameless skill cannot be reported as dropped —
 * the notice renders an empty list and the run cannot say which instruction it
 * is not following. The lookahead requires at least one non-space character.
 */
const NAME_RE = /^(?=.*[^\s])[\w\- .]{2,80}$/;

/**
 * The content guards `createSkill` has always applied, extracted so
 * `updateSkill` applies the same ones.
 *
 * They were create-only, and `updateSkill` reached the same columns through
 * `patch.body?.trim() ?? existing.body` — `??` treats "" as a value, not as
 * absent, so `PATCH {"body":"   "}` (which passes the route's
 * `z.string().min(1)`) stored an empty body. A skill with an empty body stays
 * `enabled` on every run it is attached to, is counted by `rows.length` in
 * buildSkillsBlock, and is rendered under the header "The user has enabled the
 * following research skills for this run. Honor them." carrying no
 * instruction — the exact header-over-absent-content failure buildSkillsBlock
 * was fixed for, reintroduced from the producer side where its fix cannot see
 * it.
 */
function assertSkillContent(patch: Partial<SkillInput>) {
  if (patch.name !== undefined && !NAME_RE.test(patch.name)) throw badRequest("invalid_name");
  if (patch.description !== undefined && !patch.description.trim()) throw badRequest("invalid_description");
  if (patch.body !== undefined && !patch.body.trim()) throw badRequest("invalid_body");
  if (patch.body !== undefined && patch.body.length > 12_000) throw badRequest("body_too_large");
}

/**
 * Project scope must name a project that exists and belongs to the caller.
 *
 * `createSkill` checked this; `updateSkill` did not, so a PATCH could move a
 * skill to any project id at all — including one that does not exist, or
 * another user's. The skill does not leak (every read path filters by userId),
 * it disappears: `listSkillsForUser(userId, { projectId })` matches on
 * `scope: "global" OR projectId: <this project>`, so the skill silently drops
 * out of the picker for the project the user meant to scope it to. A
 * user-authored constraint vanishing with no error is the same absence this
 * module's consumer was hardened against.
 */
async function assertProjectScope(userId: string, projectId: string | null | undefined) {
  if (!projectId) throw badRequest("project_required_for_project_scope");
  const proj = await prisma.project.findUnique({ where: { id: projectId } });
  if (!proj) throw notFound();
  if (proj.userId !== userId) throw forbidden();
}

export async function listSkillsForUser(userId: string, opts?: { projectId?: string | null }) {
  return prisma.skill.findMany({
    where: {
      userId,
      ...(opts?.projectId !== undefined
        ? { OR: [{ scope: "global" }, { projectId: opts.projectId }] }
        : {}),
    },
    orderBy: [{ scope: "asc" }, { createdAt: "desc" }],
  });
}

export async function getSkillForUser(skillId: string, userId: string) {
  const s = await prisma.skill.findUnique({ where: { id: skillId } });
  if (!s) throw notFound();
  if (s.userId !== userId) throw forbidden();
  return s;
}

export async function createSkill(userId: string, input: SkillInput) {
  assertSkillContent(input);
  if (input.scope === "project") {
    await assertProjectScope(userId, input.projectId);
  }
  return prisma.skill.create({
    data: {
      userId,
      projectId: input.scope === "project" ? input.projectId : null,
      name: input.name.trim(),
      description: input.description.trim().slice(0, 1000),
      body: input.body.trim(),
      scope: input.scope ?? "global",
    },
  });
}

export async function updateSkill(
  skillId: string,
  userId: string,
  patch: Partial<SkillInput>,
) {
  const existing = await getSkillForUser(skillId, userId);
  assertSkillContent(patch);
  const nextScope = patch.scope ?? existing.scope;
  const nextProjectId =
    patch.scope === "project"
      ? patch.projectId ?? existing.projectId
      : patch.scope === "global"
        ? null
        : existing.projectId;
  // Validated against the RESULTING scope, not against `patch.scope` alone: a
  // patch that only changes projectId leaves an already-project-scoped skill
  // pointing at the new id, and that path never reached a check at all.
  if (nextScope === "project") {
    await assertProjectScope(userId, nextProjectId);
  }
  return prisma.skill.update({
    where: { id: existing.id },
    data: {
      name: patch.name?.trim() ?? existing.name,
      description: patch.description?.trim().slice(0, 1000) ?? existing.description,
      body: patch.body?.trim() ?? existing.body,
      scope: nextScope,
      projectId: nextProjectId,
    },
  });
}

export async function deleteSkill(skillId: string, userId: string) {
  await getSkillForUser(skillId, userId);
  await prisma.skill.delete({ where: { id: skillId } });
}

export async function getActiveRunSkills(runId: string) {
  const rows = await prisma.runSkill.findMany({
    where: { runId, enabled: true },
    include: { skill: true },
  });
  return rows.map((r) => r.skill);
}

export async function listRunSkills(runId: string) {
  return prisma.runSkill.findMany({
    where: { runId },
    include: { skill: true },
    orderBy: [{ skill: { scope: "asc" } }, { skill: { createdAt: "desc" } }],
  });
}

export async function setRunSkills(runId: string, userId: string, skillIds: string[]) {
  const run = await prisma.researchRun.findUnique({ where: { id: runId } });
  if (!run) throw notFound();
  if (run.userId !== userId) throw forbidden();
  if (skillIds.length > 0) {
    const owned = await prisma.skill.findMany({ where: { id: { in: skillIds }, userId } });
    if (owned.length !== skillIds.length) throw new HttpError(400, "unknown_skill_id");
  }
  await prisma.$transaction([
    prisma.runSkill.deleteMany({ where: { runId } }),
    ...(skillIds.length > 0
      ? [
          prisma.runSkill.createMany({
            data: skillIds.map((skillId) => ({ runId, skillId, enabled: true })),
            skipDuplicates: true,
          }),
        ]
      : []),
  ]);
}
