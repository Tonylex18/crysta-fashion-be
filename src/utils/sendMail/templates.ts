type EmailAction = {
  label: string;
  url: string;
};

type EmailMetric = {
  label: string;
  value: string;
};

type EmailTemplateOptions = {
  preheader?: string;
  eyebrow?: string;
  title: string;
  greeting?: string;
  summary: string;
  paragraphs?: string[];
  highlights?: string[];
  metrics?: EmailMetric[];
  action?: EmailAction;
  secondaryAction?: EmailAction;
  footerNote?: string;
};

const BRAND_NAME = "enewa_collection";
const PRIMARY = "#11143b";
const GOLD = "#b68a2f";
const GREEN = "#1f7a4d";
const TEXT = "#202432";
const MUTED = "#667085";
const SURFACE = "#ffffff";
const PAGE = "#f4efe8";
const CARD = "#f7f8fc";

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const renderAction = (action: EmailAction, variant: "primary" | "secondary" = "primary") => {
  const styles =
    variant === "primary"
      ? `background:${PRIMARY};color:#ffffff;border:1px solid ${PRIMARY};`
      : `background:#ffffff;color:${PRIMARY};border:1px solid #d6d9e4;`;

  return `
    <a
      href="${escapeHtml(action.url)}"
      style="
        display:inline-block;
        padding:14px 24px;
        border-radius:999px;
        font-size:14px;
        font-weight:700;
        line-height:1;
        text-decoration:none;
        ${styles}
      "
    >
      ${escapeHtml(action.label)}
    </a>
  `;
};

const renderMetrics = (metrics: EmailMetric[]) => {
  if (metrics.length === 0) return "";

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 28px;">
      <tr>
        ${metrics
          .map(
            (metric) => `
              <td valign="top" style="padding:0 8px 12px 0;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${CARD};border:1px solid #e6e8f0;border-radius:18px;">
                  <tr>
                    <td style="padding:18px;">
                      <div style="font-size:12px;line-height:18px;letter-spacing:0.08em;text-transform:uppercase;color:${MUTED};font-weight:700;">
                        ${escapeHtml(metric.label)}
                      </div>
                      <div style="margin-top:8px;font-size:20px;line-height:28px;color:${TEXT};font-weight:800;">
                        ${escapeHtml(metric.value)}
                      </div>
                    </td>
                  </tr>
                </table>
              </td>
            `,
          )
          .join("")}
      </tr>
    </table>
  `;
};

const renderHighlights = (highlights: string[]) => {
  if (highlights.length === 0) return "";

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 28px;background:${CARD};border:1px solid #e6e8f0;border-radius:18px;">
      <tr>
        <td style="padding:20px 22px;">
          ${highlights
            .map(
              (item) => `
                <div style="padding:0 0 12px 0;font-size:15px;line-height:24px;color:${TEXT};">
                  <span style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${GOLD};margin-right:10px;"></span>
                  ${escapeHtml(item)}
                </div>
              `,
            )
            .join("")}
        </td>
      </tr>
    </table>
  `;
};

export const renderEmailTemplate = ({
  preheader,
  eyebrow,
  title,
  greeting,
  summary,
  paragraphs = [],
  highlights = [],
  metrics = [],
  action,
  secondaryAction,
  footerNote,
}: EmailTemplateOptions) => {
  const supportEmail = process.env.SUPPORT_EMAIL || process.env.EMAIL_USER || "";
  const storeUrl = process.env.FRONTEND_URL || "http://localhost:5173";

  return `
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>${escapeHtml(title)}</title>
      </head>
      <body style="margin:0;padding:0;background:${PAGE};font-family:Arial,Helvetica,sans-serif;color:${TEXT};">
        <div style="display:none;max-height:0;overflow:hidden;opacity:0;">
          ${escapeHtml(preheader || summary)}
        </div>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${PAGE};">
          <tr>
            <td align="center" style="padding:32px 16px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:680px;">
                <tr>
                  <td style="padding:0 0 18px 8px;font-size:13px;line-height:20px;color:${MUTED};">
                    ${BRAND_NAME}
                  </td>
                </tr>
                <tr>
                  <td style="background:${PRIMARY};border-radius:28px 28px 0 0;padding:28px 32px 32px;">
                    <div style="display:inline-block;padding:8px 14px;border-radius:999px;background:rgba(255,255,255,0.12);font-size:12px;line-height:16px;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;font-weight:700;">
                      ${escapeHtml(eyebrow || BRAND_NAME)}
                    </div>
                    <h1 style="margin:18px 0 0;font-size:34px;line-height:42px;color:#ffffff;font-weight:800;">
                      ${escapeHtml(title)}
                    </h1>
                    <p style="margin:16px 0 0;font-size:16px;line-height:28px;color:rgba(255,255,255,0.82);">
                      ${escapeHtml(summary)}
                    </p>
                  </td>
                </tr>
                <tr>
                  <td style="background:${SURFACE};border-radius:0 0 28px 28px;padding:32px;border:1px solid #e9dfd0;border-top:none;">
                    ${
                      greeting
                        ? `<p style="margin:0 0 18px;font-size:16px;line-height:28px;color:${TEXT};font-weight:700;">${escapeHtml(greeting)}</p>`
                        : ""
                    }
                    ${renderMetrics(metrics)}
                    ${
                      paragraphs.length > 0
                        ? paragraphs
                            .map(
                              (paragraph) => `
                                <p style="margin:0 0 16px;font-size:15px;line-height:26px;color:${TEXT};">
                                  ${escapeHtml(paragraph)}
                                </p>
                              `,
                            )
                            .join("")
                        : ""
                    }
                    ${renderHighlights(highlights)}
                    ${
                      action || secondaryAction
                        ? `
                          <div style="padding:4px 0 8px;">
                            ${action ? renderAction(action, "primary") : ""}
                            ${secondaryAction ? `<span style="display:inline-block;width:12px;"></span>${renderAction(secondaryAction, "secondary")}` : ""}
                          </div>
                        `
                        : ""
                    }
                    <div style="margin-top:28px;padding-top:22px;border-top:1px solid #eceef4;">
                      <p style="margin:0;font-size:13px;line-height:22px;color:${MUTED};">
                        ${escapeHtml(footerNote || (supportEmail ? `Need help? Reply to this email or contact ${supportEmail}.` : "Need help? Reply to this email."))}
                      </p>
                      <p style="margin:12px 0 0;font-size:13px;line-height:22px;color:${MUTED};">
                        <a href="${escapeHtml(storeUrl)}" style="color:${GREEN};text-decoration:none;font-weight:700;">Visit ${BRAND_NAME}</a>
                      </p>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `;
};

export const renderOtpEmailTemplate = (payload: {
  title: string;
  summary: string;
  otp: string | number;
  action?: EmailAction;
}) =>
  renderEmailTemplate({
    preheader: `Your verification code is ${payload.otp}`,
    eyebrow: "Verification",
    title: payload.title,
    summary: payload.summary,
    paragraphs: [
      "Use the verification code below to continue. For security, only enter this code on the official enewa_collection website.",
    ],
    highlights: [`Your one-time verification code is ${String(payload.otp)}`],
    action: payload.action,
    footerNote: "If you did not request this code, you can ignore this email.",
  });
