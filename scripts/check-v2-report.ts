import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const report = await prisma.finalReport.findFirst({
    where: { runId: "cmt7dq3ls0001zlkf6kklrq49" },
    orderBy: { createdAt: "desc" },
  });
  console.log("completionCriteriaPassed:", report?.completionCriteriaPassed);
  console.log("completionConfidence:", report?.completionConfidence);
  console.log("\nopenQuestions:");
  console.log(JSON.stringify((report?.json as any)?.openQuestions, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
