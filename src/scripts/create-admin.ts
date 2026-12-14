/**
 * One-off script to create (or promote) an admin account.
 *
 * Usage:
 *   ADMIN_PASSWORD='<strong password>' npm run create-admin -- --email admin@example.com --name "Jane Doe"
 *
 * If ADMIN_PASSWORD is not set, the script prompts for it, so the password stays
 * out of your shell history. If the email already belongs to a user, that user is
 * promoted to ADMIN, marked verified, and given the new password.
 */
import "dotenv/config";
import readline from "readline";
import validator from "validator";
import { prisma } from "../utils/prisma";
import { hashPassword } from "../utils/password.util.spec";
import { Role } from "../shared/enums/user-role.enum";

const getArg = (flag: string) => {
  const index = process.argv.indexOf(flag);
  return index !== -1 ? process.argv[index + 1] : undefined;
};

const prompt = (question: string) =>
  new Promise<string>((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });

const main = async () => {
  const email = getArg("--email")?.trim().toLowerCase();
  const name = getArg("--name")?.trim() || "Admin";

  if (!email || !validator.isEmail(email)) {
    throw new Error('Pass a valid email: --email admin@example.com');
  }

  const password = process.env.ADMIN_PASSWORD || (await prompt("Admin password (min 12 chars): "));
  if (!password || password.length < 12) {
    throw new Error("Password must be at least 12 characters long.");
  }

  const hashed = hashPassword(password);
  const existing = await prisma.user.findUnique({ where: { email } });

  if (existing) {
    await prisma.user.update({
      where: { id: existing.id },
      data: {
        role: Role.ADMIN,
        isEmailVerified: true,
        password: hashed,
        passwordHash: hashed,
        otp: null,
        otpExpiration: null,
      },
    });
    console.log(`Promoted existing user ${email} to ADMIN and reset their password.`);
    return;
  }

  await prisma.user.create({
    data: {
      email,
      name,
      password: hashed,
      passwordHash: hashed,
      role: Role.ADMIN,
      isEmailVerified: true,
    },
  });
  console.log(`Created ADMIN ${email}.`);
};

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
