/**
 * Recreates the project every start-arr-*.ts script assumes exists.
 *
 * Those scripts hardcode a USER_ID and PROJECT_ID and pass both straight to
 * createRun without creating either. The project was lost (cause unknown — no
 * test deletes one unscoped, and a schema reset would also have taken the 331
 * canonical memory rows that survived), so the next paid run would have died
 * on a foreign key before spending anything. Found by the pre-spend gate.
 *
 * Idempotent: creates only what is missing, and never overwrites an existing
 * row. Prints what it found versus what it made, because "already there" and
 * "just created it" are different facts and a script that reports them
 * identically is the defect this project keeps producing.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so";
const PROJECT_TITLE = "AAMR — LLM Memory Mechanisms";

async function main() {
  const user = await prisma.user.findUnique({ where: { id: USER_ID }, select: { id: true, email: true } });
  if (!user) {
    console.error(
      `user ${USER_ID} does not exist. Not creating one: a run's owner is an identity, ` +
        `and inventing it here would hide whatever removed it.`,
    );
    await prisma.$disconnect();
    process.exit(1);
  }
  console.log(`user      FOUND    ${user.id} (${user.email})`);

  const existing = await prisma.project.findUnique({ where: { id: PROJECT_ID }, select: { id: true, title: true, userId: true } });
  if (existing) {
    if (existing.userId !== USER_ID) {
      console.error(`project ${PROJECT_ID} exists but belongs to ${existing.userId}, not ${USER_ID}. Refusing to touch it.`);
      await prisma.$disconnect();
      process.exit(1);
    }
    console.log(`project   FOUND    ${existing.id} ("${existing.title}") — left untouched`);
    await prisma.$disconnect();
    return;
  }

  const created = await prisma.project.create({
    data: {
      id: PROJECT_ID,
      userId: USER_ID,
      title: PROJECT_TITLE,
      description:
        "Autonomous research into LLM agent memory mechanisms. Recreated 2026-08-30 after the original row was lost; " +
        "same id so the existing start-arr-*.ts scripts resolve against it.",
    },
    select: { id: true, title: true },
  });
  console.log(`project   CREATED  ${created.id} ("${created.title}")`);

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("FAILED:", err);
  await prisma.$disconnect();
  process.exit(1);
});
