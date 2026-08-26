import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const users = await prisma.user.findMany({ select: { id: true, email: true } });
  console.log("users:", JSON.stringify(users, null, 2));

  const projects = await prisma.project.findMany({ select: { id: true, title: true, userId: true, domain: true } });
  console.log("projects:", JSON.stringify(projects, null, 2));

  const runs = await prisma.researchRun.findMany({
    select: { id: true, projectId: true, status: true, researchGoal: true, createdAt: true, maxModelCostUsd: true },
    orderBy: { createdAt: "asc" },
  });
  console.log("runs:", JSON.stringify(runs, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
