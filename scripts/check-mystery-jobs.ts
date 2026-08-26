import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

const ids = ["cmt7b2hik000p1pwoabpspq15", "cmt7b2hgn000f1pwopexch575", "cmt7b2hem00051pwouz1m6wg6"];

async function main() {
  for (const id of ids) {
    const run = await prisma.researchRun.findUnique({ where: { id } });
    console.log(`${id}: ${run ? `EXISTS (status=${run.status}, createdAt=${run.createdAt.toISOString()})` : "does not exist in Postgres"}`);
  }
  const recentRuns = await prisma.researchRun.findMany({
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, status: true, createdAt: true, researchGoal: true },
  });
  console.log("\n=== 10 most recent runs in Postgres ===");
  console.log(JSON.stringify(recentRuns, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
