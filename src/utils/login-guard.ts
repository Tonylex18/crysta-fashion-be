import { prisma } from "./prisma";

// Account lockout: this many wrong passwords in a row lock sign-in for LOGIN_LOCK_MINUTES,
// even with the right password. The per-email rate limiter gives the same answer for
// addresses with no account, so the lock can't be used to find which accounts exist.
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_MINUTES = 15;
export const LOGIN_LOCKED_CODE = "LOGIN_LOCKED";

export const loginLockedBody = {
	success: false,
	code: LOGIN_LOCKED_CODE,
	message: `Too many failed sign-in attempts. Please try again in ${LOGIN_LOCK_MINUTES} minutes.`,
};

type LockableUser = { id: string; failedLoginCount: number; loginLockedUntil: Date | null };

export const isLoginLocked = (user: Pick<LockableUser, "loginLockedUntil">) =>
	!!user.loginLockedUntil && user.loginLockedUntil.getTime() > Date.now();

/** Counts a wrong password. Returns true when this failure locked the account. */
export const recordFailedLogin = async (userId: string) => {
	const { failedLoginCount } = await prisma.user.update({
		where: { id: userId },
		data: { failedLoginCount: { increment: 1 } },
		select: { failedLoginCount: true },
	});
	if (failedLoginCount < LOGIN_MAX_FAILURES) {
		return false;
	}
	// Conditional, so concurrent failures lock once and the counter starts again from zero.
	const { count } = await prisma.user.updateMany({
		where: { id: userId, failedLoginCount: { gte: LOGIN_MAX_FAILURES } },
		data: {
			failedLoginCount: 0,
			loginLockedUntil: new Date(Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000),
		},
	});
	return count > 0;
};

/** Clears the failure count after a correct password. Skips the write when there is nothing to clear. */
export const clearFailedLogins = async (user: LockableUser) => {
	if (user.failedLoginCount === 0 && !user.loginLockedUntil) {
		return;
	}
	await prisma.user.update({
		where: { id: user.id },
		data: { failedLoginCount: 0, loginLockedUntil: null },
	});
};
