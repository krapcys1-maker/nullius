import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

async function main() {
  const mem = await prisma.agentMemory.findFirst({
    where: { runId: "cmt7dq3ls0001zlkf6kklrq49", title: "Prior research memory (recalled)" },
    select: { content: true },
  });
  console.log(mem?.content ?? "(none)");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
