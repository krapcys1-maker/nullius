import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const ops = await prisma.memoryOperation.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 5 * 60 * 1000) } },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
  console.log(`MemoryOperation rows in the last 5 min: ${ops.length}`);
  for (const o of ops) {
    console.log(`  ${o.createdAt.toISOString()} ${o.operation} status=${o.status} recordsReturned=${o.recordsReturned ?? "-"}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
