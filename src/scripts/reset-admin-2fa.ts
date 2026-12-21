/**
 * Server-side reset of an admin's two-step sign-in, for an admin who has lost both their
 * authenticator and their recovery codes. There is deliberately no way to do this in the app.
 *
 * Usage:
 *   npm run reset-admin-2fa -- --email admin@example.com
 *
 * Removes the admin's secret and recovery codes and signs them out everywhere. At their next
 * sign-in (password first) they set up two-step sign-in again. Check the person's identity
 * before running it.
 */
import "dotenv/config";
import { prisma } from "../utils/prisma";
import { Role } from "../shared/enums/user-role.enum";
import { resetTotp } from "../modules/admin/admin-2fa.service";

const getArg = (flag: string) => {
  const index = process.argv.indexOf(flag);
  return index !== -1 ? process.argv[index + 1] : undefined;
};

const main = async () => {
  const email = getArg("--email")?.trim().toLowerCase();
  if (!email) throw new Error("Pass the admin's email: --email admin@example.com");

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true } });
  if (!user || user.role !== Role.ADMIN) throw new Error(`No admin account with the email ${email}.`);

  await resetTotp(user.id);
  console.log(`Two-step sign-in reset for ${email}. They will set it up again at their next sign-in.`);
};

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : "Reset failed");
    await prisma.$disconnect();
    process.exit(1);
  });
