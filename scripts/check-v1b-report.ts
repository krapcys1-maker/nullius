import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const report = await prisma.finalReport.findFirst({
    where: { runId: "cmt7b6j8c0001sw89ni6s7s6o" },
    orderBy: { createdAt: "desc" },
  });
  console.log(JSON.stringify((report?.json as any)?.openQuestions, null, 2));
  console.log("---unresolvedGaps---");
  console.log(JSON.stringify((report?.json as any)?.unresolvedGaps, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
