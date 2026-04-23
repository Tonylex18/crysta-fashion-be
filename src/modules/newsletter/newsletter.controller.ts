import { Request, Response } from "express";
import validator from "validator";
import { prisma } from "../../utils/prisma";
import { subscribeEmailToNewsletter } from "../notifications/automation.service";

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

    const subscription = await subscribeEmailToNewsletter({
      email,
      userId: existingUser?.id,
      source: "landing_page",
    });

    return res.status(200).json({
      success: true,
      message: "Subscribed successfully",
      subscription: {
        id: subscription.id,
        email: subscription.email,
        is_active: subscription.isActive,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to subscribe" });
  }
};
