import { Request, Response } from "express";
import validator from "validator";
import { prisma } from "../../utils/prisma";
import { subscribeEmailToNewsletter } from "../notifications/automation.service";
import logger from "../../utils/logging";

export const subscribeNewsletter = async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();

    if (!email || !validator.isEmail(email)) {
      return res.status(400).json({ message: "Please provide a valid email address" });
    }

    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    await subscribeEmailToNewsletter({
      email,
      userId: existingUser?.id,
      source: "landing_page",
    });

    // Same answer whether or not the address was already subscribed, and nothing about the
    // stored record, so the form can't be used to look up who is on the list.
    return res.status(200).json({ success: true, message: "Subscribed successfully" });
  } catch (error: any) {
    logger.errors.error(`Newsletter subscribe failed: ${error?.message}`);
    return res.status(500).json({ message: "We couldn't subscribe you right now. Please try again." });
  }
};
