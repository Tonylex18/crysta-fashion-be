import "dotenv/config";
import { prisma } from "../utils/prisma";
import { formatSeedReport, seedContent } from "../modules/content/content.seed";

// npm run seed:content — adds the default storefront content where it is missing.
// Safe to re-run: existing content (including admin edits) is never changed. See content.seed.ts.

const main = async () => {
	const report = await prisma.$transaction((tx) => seedContent(tx), { timeout: 30_000 });
	console.log(formatSeedReport(report));
};

main()
	.then(() => prisma.$disconnect())
	.catch(async (error) => {
		console.error("Content seed failed; nothing was changed.", (error as Error)?.message);
		await prisma.$disconnect();
		process.exit(1);
	});
