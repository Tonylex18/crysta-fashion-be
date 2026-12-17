import nodemailer from 'nodemailer';

const sendEmail = async (to: string, subject: string, text: string, html?: string) => {
  try {
    const fromAddress = process.env.EMAIL_FROM || (process.env.EMAIL_USER ? `enewa_collection <${process.env.EMAIL_USER}>` : undefined);

    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    });

    await transporter.sendMail({
      from: fromAddress,
      to,
      subject,
      text,
      html,
    });

    console.log("Email sent successfully");
  } catch (error) {
    console.error("Error sending email:", (error as Error)?.message);
    if (process.env.NODE_ENV === "production") {
      throw error;
    }
    // In non-production, don't block core flows on email delivery.
  }
};

export default sendEmail;
