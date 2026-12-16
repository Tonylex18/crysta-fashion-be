import { Request, Response } from "express";
import validator from "validator";
import { prisma } from "../../utils/prisma";
import { createAdminNotificationsForChannel } from "../notifications/admin-notification.service";
import { sendContactAcknowledgementEmail } from "../notifications/automation.service";
import { Role } from "../../shared/enums/user-role.enum";
import { ContactMessageStatus } from "../../generated/prisma/client";

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const mapContactMessage = (message: any) => ({
  id: message.id,
  name: message.name,
  email: message.email,
  subject: message.subject,
  message: message.message,
  status: String(message.status).toLowerCase(),
  user_id: message.userId ?? undefined,
  created_at: message.createdAt,
  updated_at: message.updatedAt,
});

const parseStatus = (value: string) => {
  const normalized = value.trim().toUpperCase();
  if (normalized === "NEW") return ContactMessageStatus.NEW;
  if (normalized === "READ") return ContactMessageStatus.READ;
  if (normalized === "CLOSED") return ContactMessageStatus.CLOSED;
  return null;
};

// Upper bounds for public contact submissions.
const CONTACT_LIMITS = { name: 100, email: 254, subject: 150, message: 5000 } as const;

export const createContactMessage = async (req: Request, res: Response) => {
  try {
    const { name, email, subject, message } = req.body ?? {};

    if (!name || !email || !subject || !message) {
      return res.status(400).json({ message: "Name, email, subject, and message are required" });
    }
    if (!validator.isEmail(String(email))) {
      return res.status(400).json({ message: "Please provide a valid email address" });
    }
    if (
      String(name).trim().length > CONTACT_LIMITS.name ||
      String(email).trim().length > CONTACT_LIMITS.email ||
      String(subject).trim().length > CONTACT_LIMITS.subject ||
      String(message).trim().length > CONTACT_LIMITS.message
    ) {
      return res.status(400).json({
        message: `Please keep your name under ${CONTACT_LIMITS.name} characters, the subject under ${CONTACT_LIMITS.subject} and the message under ${CONTACT_LIMITS.message}`,
      });
    }

    const existingUser = await prisma.user.findUnique({
      where: { email: String(email).trim().toLowerCase() },
      select: { id: true },
    });

    const contactMessage = await prisma.contactMessage.create({
      data: {
        name: String(name).trim(),
        email: String(email).trim().toLowerCase(),
        subject: String(subject).trim(),
        message: String(message).trim(),
        userId: existingUser?.id,
      },
    });

    await createAdminNotificationsForChannel("customerMessages", {
      type: "customer_message",
      title: "New customer message",
      message: `${contactMessage.name} sent a new message: ${contactMessage.subject}`,
      link: "/chats",
      metadata: { contactMessageId: contactMessage.id, email: contactMessage.email },
    });

    await sendContactAcknowledgementEmail({ email: contactMessage.email });

    return res.status(201).json({
      success: true,
      message: "Message sent successfully",
      contact_message: mapContactMessage(contactMessage),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to send message" });
  }
};

export const listContactMessages = async (req: Request, res: Response) => {
  try {
    if (req.user?.role !== Role.ADMIN) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const messages = await prisma.contactMessage.findMany({
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    });

    return res.status(200).json({ messages: messages.map(mapContactMessage) });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to fetch contact messages" });
  }
};

export const updateContactMessageStatus = async (req: Request, res: Response) => {
  try {
    if (req.user?.role !== Role.ADMIN) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const { id } = req.params;
    const { status } = req.body ?? {};

    if (!uuidRegex.test(id)) {
      return res.status(400).json({ message: "Invalid contact message id" });
    }
    if (!status) {
      return res.status(400).json({ message: "Status is required" });
    }

    const parsed = parseStatus(String(status));
    if (!parsed) {
      return res.status(400).json({ message: "Invalid contact message status" });
    }

    const updated = await prisma.contactMessage.update({
      where: { id },
      data: { status: parsed },
    });

    return res.status(200).json({
      success: true,
      message: "Contact message updated successfully",
      contact_message: mapContactMessage(updated),
    });
  } catch (error: any) {
    return res.status(500).json({ message: error.message || "Failed to update contact message" });
  }
};
