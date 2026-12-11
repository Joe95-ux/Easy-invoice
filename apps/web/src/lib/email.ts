import { Resend } from "resend";
import { PRO_SUPPORT_SLA, SUPPORT_EMAIL, supportEmailSubject } from "@/lib/support";

function getResend() {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is not configured");
  }
  return new Resend(apiKey);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatPersonalMessage(message?: string): string {
  const trimmed = message?.trim();
  if (!trimmed) return "";
  return `<p>${escapeHtml(trimmed).replace(/\n/g, "<br />")}</p>`;
}

export function isEmailConfigured(): boolean {
  if (!process.env.RESEND_API_KEY?.trim()) return false;
  // Production must use a verified from-address (not Resend's onboarding sender).
  if (process.env.NODE_ENV === "production" && !process.env.RESEND_FROM_EMAIL?.trim()) {
    return false;
  }
  return true;
}

/** From-address for outbound mail. Dev may fall back to Resend onboarding. */
export function getEmailFromAddress(): string {
  const from = process.env.RESEND_FROM_EMAIL?.trim();
  if (from) return from;
  if (process.env.NODE_ENV === "production") {
    throw new Error("RESEND_FROM_EMAIL is required in production");
  }
  return "Easy Invoice <onboarding@resend.dev>";
}

type SendInvoiceEmailInput = {
  to: string;
  companyName: string;
  invoiceNumber: string;
  total: string;
  pdfBuffer: Buffer;
  viewUrl?: string;
  /** Direct payment URL from the invoice scan-to-pay QR. */
  payUrl?: string;
  /** Link to the client portal login (optionally prefilled). */
  portalUrl?: string;
  message?: string;
  subject?: string;
  customFieldRows?: Array<{ label: string; value: string }>;
  /** When set, client replies go to the company instead of the platform From. */
  replyTo?: string | null;
};

function sanitizeReplyTo(email?: string | null): string | undefined {
  const trimmed = email?.trim();
  if (!trimmed || !trimmed.includes("@")) return undefined;
  return trimmed;
}

function formatCustomFieldsHtml(
  rows?: Array<{ label: string; value: string }>,
): string {
  if (!rows?.length) return "";
  const items = rows
    .map(
      (row) =>
        `<li><strong>${escapeHtml(row.label)}:</strong> ${escapeHtml(row.value)}</li>`,
    )
    .join("");
  return `<div style="margin:16px 0"><p style="margin:0 0 8px;font-weight:600">Details</p><ul style="margin:0;padding-left:18px">${items}</ul></div>`;
}

function formatPortalLink(portalUrl?: string): string {
  if (!portalUrl) return "";
  return `<p style="margin-top:12px;font-size:14px"><a href="${escapeHtml(portalUrl)}">Open your client portal</a> to see all invoices and estimates from this business.</p>`;
}

export async function sendInvoiceEmail(input: SendInvoiceEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const viewLink = input.viewUrl
    ? `<p><a href="${escapeHtml(input.viewUrl)}">View invoice online</a></p>`
    : "";
  const payLink = input.payUrl
    ? `<p>Pay this invoice: <a href="${escapeHtml(input.payUrl)}">${escapeHtml(input.payUrl)}</a></p>`
    : "";
  const portalLink = formatPortalLink(input.portalUrl);
  const personalMessage = formatPersonalMessage(input.message);
  const subject =
    input.subject?.trim() ||
    `Invoice ${input.invoiceNumber} from ${input.companyName}`;

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
    subject,
    html: `
      <p>Hello,</p>
      ${personalMessage}
      <p>Please find attached invoice <strong>${input.invoiceNumber}</strong> from <strong>${input.companyName}</strong>.</p>
      <p>Total due: <strong>${input.total}</strong></p>
      ${formatCustomFieldsHtml(input.customFieldRows)}
      ${viewLink}
      ${payLink}
      ${portalLink}
      <p>Thank you for your business.</p>
    `,
    attachments: [
      {
        filename: `${input.invoiceNumber}.pdf`,
        content: input.pdfBuffer,
      },
    ],
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendLateFeeNoticeEmailInput = {
  to: string;
  companyName: string;
  invoiceNumber: string;
  feeAmount: string;
  newBalance: string;
  viewUrl?: string;
  replyTo?: string | null;
};

export async function sendLateFeeNoticeEmail(input: SendLateFeeNoticeEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();
  const viewLink = input.viewUrl
    ? `<p><a href="${escapeHtml(input.viewUrl)}">View invoice online</a></p>`
    : "";

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
    subject: `Late fee applied: Invoice ${input.invoiceNumber} from ${input.companyName}`,
    html: `
      <p>Hello,</p>
      <p>A late fee of <strong>${escapeHtml(input.feeAmount)}</strong> has been added to invoice <strong>${escapeHtml(input.invoiceNumber)}</strong> from <strong>${escapeHtml(input.companyName)}</strong>.</p>
      <p>Updated amount due: <strong>${escapeHtml(input.newBalance)}</strong></p>
      ${viewLink}
      <p>If you have already sent payment, please disregard this message.</p>
      <p>Thank you.</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type PaymentPlanInstallmentRow = {
  label: string;
  dueDateLabel: string;
  amount: string;
};

type SendPaymentPlanOfferEmailInput = {
  to: string;
  companyName: string;
  invoiceNumber: string;
  total: string;
  installments: PaymentPlanInstallmentRow[];
  viewUrl?: string;
  replyTo?: string | null;
};

export async function sendPaymentPlanOfferEmail(input: SendPaymentPlanOfferEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();
  const viewLink = input.viewUrl
    ? `<p><a href="${escapeHtml(input.viewUrl)}">View invoice and pay online</a></p>`
    : "";
  const rows = input.installments
    .map(
      (row) =>
        `<li>${escapeHtml(row.label)} — <strong>${escapeHtml(row.amount)}</strong> due ${escapeHtml(row.dueDateLabel)}</li>`,
    )
    .join("");

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
    subject: `Payment plan for invoice ${input.invoiceNumber} from ${input.companyName}`,
    html: `
      <p>Hello,</p>
      <p><strong>${escapeHtml(input.companyName)}</strong> has set up a payment plan for invoice <strong>${escapeHtml(input.invoiceNumber)}</strong>.</p>
      <p>Total remaining: <strong>${escapeHtml(input.total)}</strong></p>
      <p>Schedule:</p>
      <ul>${rows}</ul>
      ${viewLink}
      <p>Pay each installment by its due date. If you have questions, reply to this email.</p>
      <p>Thank you.</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendCreditNoteEmailInput = {
  to: string;
  companyName: string;
  creditNoteNumber: string;
  invoiceNumber: string;
  total: string;
  pdfBuffer: Buffer;
  viewUrl?: string;
  portalUrl?: string;
  message?: string;
  subject?: string;
  replyTo?: string | null;
};

export async function sendCreditNoteEmail(input: SendCreditNoteEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const viewLink = input.viewUrl
    ? `<p><a href="${input.viewUrl}">View credit note online</a></p>`
    : "";
  const portalLink = formatPortalLink(input.portalUrl);
  const personalMessage = formatPersonalMessage(input.message);
  const subject =
    input.subject?.trim() ||
    `Credit note ${input.creditNoteNumber} from ${input.companyName}`;

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
    subject,
    html: `
      <p>Hello,</p>
      ${personalMessage}
      <p>Please find attached credit note <strong>${input.creditNoteNumber}</strong> from <strong>${input.companyName}</strong>, applied to invoice <strong>${input.invoiceNumber}</strong>.</p>
      <p>Credit total: <strong>${input.total}</strong></p>
      ${viewLink}
      ${portalLink}
      <p>Thank you for your business.</p>
    `,
    attachments: [
      {
        filename: `${input.creditNoteNumber}.pdf`,
        content: input.pdfBuffer,
      },
    ],
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendEstimateEmailInput = {
  to: string;
  companyName: string;
  estimateNumber: string;
  total: string;
  pdfBuffer: Buffer;
  viewUrl?: string;
  portalUrl?: string;
  message?: string;
  subject?: string;
  customFieldRows?: Array<{ label: string; value: string }>;
  /** When set, client replies go to the company instead of the platform From. */
  replyTo?: string | null;
};

export async function sendEstimateEmail(input: SendEstimateEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const viewLink = input.viewUrl
    ? `<p><a href="${input.viewUrl}">View estimate online</a></p>`
    : "";
  const portalLink = formatPortalLink(input.portalUrl);
  const personalMessage = formatPersonalMessage(input.message);
  const subject =
    input.subject?.trim() ||
    `Estimate ${input.estimateNumber} from ${input.companyName}`;

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
    subject,
    html: `
      <p>Hello,</p>
      ${personalMessage}
      <p>Please find attached estimate <strong>${input.estimateNumber}</strong> from <strong>${input.companyName}</strong>.</p>
      <p>Total estimate: <strong>${input.total}</strong></p>
      ${formatCustomFieldsHtml(input.customFieldRows)}
      ${viewLink}
      ${portalLink}
      <p>We look forward to working with you.</p>
    `,
    attachments: [
      {
        filename: `${input.estimateNumber}.pdf`,
        content: input.pdfBuffer,
      },
    ],
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendEstimateAcceptedEmailInput = {
  to: string;
  companyName: string;
  estimateNumber: string;
  signerName: string;
  viewUrl?: string;
  pdfBuffer?: Buffer;
};

export async function sendEstimateAcceptedEmail(input: SendEstimateAcceptedEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const viewLink = input.viewUrl
    ? `<p><a href="${input.viewUrl}">View signed estimate online</a></p>`
    : "";
  const attachments = input.pdfBuffer
    ? [
        {
          filename: `${input.estimateNumber}-signed.pdf`,
          content: input.pdfBuffer,
        },
      ]
    : undefined;

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject: `You signed estimate ${input.estimateNumber} from ${input.companyName}`,
    html: `
      <p>Hello${input.signerName ? ` ${escapeHtml(input.signerName)}` : ""},</p>
      <p>This confirms that you signed and accepted estimate <strong>${escapeHtml(input.estimateNumber)}</strong> from <strong>${escapeHtml(input.companyName)}</strong>.</p>
      ${input.pdfBuffer ? "<p>A copy of the signed estimate is attached for your records.</p>" : ""}
      ${viewLink}
      <p>If you did not intend to accept this estimate, please contact ${escapeHtml(input.companyName)} directly.</p>
    `,
    ...(attachments ? { attachments } : {}),
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendTeamInviteEmailInput = {
  to: string;
  companyName: string;
  role: string;
  inviteUrl: string;
  inviterEmail: string;
};

export async function sendTeamInviteEmail(input: SendTeamInviteEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject: `You're invited to join ${input.companyName} on Invoice Desk`,
    html: `
      <p>Hello,</p>
      <p><strong>${input.inviterEmail}</strong> invited you to join <strong>${input.companyName}</strong> on Invoice Desk as a <strong>${input.role.toLowerCase()}</strong>.</p>
      <p><a href="${input.inviteUrl}">Accept invitation</a></p>
      <p>This link expires in 7 days. If you don't have an account yet, you'll be asked to sign up first.</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendFeedbackEmailInput = {
  fromEmail: string;
  companyName: string;
  message: string;
};

export async function sendFeedbackEmail(input: SendFeedbackEmailInput) {
  const from = getEmailFromAddress();
  const supportEmail =
    process.env.SUPPORT_EMAIL ?? process.env.NEXT_PUBLIC_SUPPORT_EMAIL ?? "support@invoicedesk.app";
  const resend = getResend();

  const escapedMessage = input.message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br />");

  const { data, error } = await resend.emails.send({
    from,
    to: supportEmail,
    replyTo: input.fromEmail,
    subject: `Invoice Desk feedback from ${input.fromEmail}`,
    html: `
      <p><strong>From:</strong> ${input.fromEmail}</p>
      <p><strong>Company:</strong> ${input.companyName}</p>
      <hr />
      <p>${escapedMessage}</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendContactEmailInput = {
  fromEmail: string;
  companyName: string;
  subject: string;
  topic: string;
  message: string;
  priority?: boolean;
  plan?: string;
};

export async function sendContactEmail(input: SendContactEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const escapedMessage = input.message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br />");

  const escapedSubject = input.subject
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  const { data, error } = await resend.emails.send({
    from,
    to: SUPPORT_EMAIL,
    replyTo: input.fromEmail,
    subject: supportEmailSubject(input.subject, Boolean(input.priority)),
    html: `
      <p><strong>From:</strong> ${input.fromEmail}</p>
      <p><strong>Company:</strong> ${input.companyName}</p>
      <p><strong>Plan:</strong> ${input.priority ? "Pro · priority queue" : input.plan ?? "Free"}</p>
      ${
        input.priority
          ? `<p><strong>SLA:</strong> Reply by the ${PRO_SUPPORT_SLA}.</p>`
          : ""
      }
      <p><strong>Topic:</strong> ${input.topic}</p>
      <p><strong>Subject:</strong> ${escapedSubject}</p>
      <hr />
      <p>${escapedMessage}</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendPaymentConfirmationEmailInput = {
  to: string;
  companyName: string;
  invoiceNumber: string;
  receiptNumber: string;
  amount: string;
  invoicePdfBuffer: Buffer;
  receiptPdfBuffer: Buffer;
};

export async function sendPaymentConfirmationEmail(input: SendPaymentConfirmationEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject: `Payment received — Receipt ${input.receiptNumber} for Invoice ${input.invoiceNumber}`,
    html: `
      <p>Hello,</p>
      <p>Thank you for your payment of <strong>${input.amount}</strong> to <strong>${input.companyName}</strong>.</p>
      <p>Receipt <strong>${input.receiptNumber}</strong> has been issued for invoice <strong>${input.invoiceNumber}</strong>.</p>
      <p>Attached are your payment receipt and the updated invoice showing payments received.</p>
      <p>Thank you for your business.</p>
    `,
    attachments: [
      {
        filename: `${input.receiptNumber}.pdf`,
        content: input.receiptPdfBuffer,
      },
      {
        filename: `${input.invoiceNumber}.pdf`,
        content: input.invoicePdfBuffer,
      },
    ],
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendAuditAlertEmailInput = {
  to: string[];
  companyName: string;
  actionLabel: string;
  summary: string;
  actorLabel: string;
  occurredAt: Date;
  activityUrl: string;
};

export async function sendAuditAlertEmail(input: SendAuditAlertEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const escapedSummary = input.summary
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  const occurredAt = input.occurredAt.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject: `[${input.companyName}] ${input.actionLabel}`,
    html: `
      <p>A sensitive activity was recorded on your Invoice Desk account.</p>
      <p><strong>Company:</strong> ${input.companyName}</p>
      <p><strong>Action:</strong> ${input.actionLabel}</p>
      <p><strong>Details:</strong> ${escapedSummary}</p>
      <p><strong>By:</strong> ${input.actorLabel}</p>
      <p><strong>When:</strong> ${occurredAt}</p>
      <p><a href="${input.activityUrl}">View activity log</a></p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendTeamNotificationEmailInput = {
  to: string[];
  companyName: string;
  title: string;
  body: string;
  linkUrl?: string | null;
};

export async function sendTeamNotificationEmail(input: SendTeamNotificationEmailInput) {
  if (input.to.length === 0) return null;

  const from = getEmailFromAddress();
  const resend = getResend();

  const link = input.linkUrl
    ? `<p><a href="${escapeHtml(input.linkUrl)}">Open in Invoice Desk</a></p>`
    : "";

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject: `[${input.companyName}] ${input.title}`,
    html: `
      <p><strong>${escapeHtml(input.title)}</strong></p>
      <p>${escapeHtml(input.body)}</p>
      ${link}
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendClientPortalMagicLinkEmailInput = {
  to: string;
  links: Array<{ companyName: string; url: string }>;
  clientName?: string;
  /** When true, copy reads as a staff invite rather than a self-serve sign-in. */
  invitedByStaff?: boolean;
};

/** Email one or more client-portal magic links (one button per company). */
export async function sendClientPortalMagicLinkEmail(
  input: SendClientPortalMagicLinkEmailInput,
) {
  const from = getEmailFromAddress();
  const resend = getResend();

  const buttons = input.links
    .map(
      (link) =>
        `<p style="margin:16px 0"><a href="${escapeHtml(link.url)}" style="display:inline-block;padding:10px 16px;background:#3554a9;color:#fff;text-decoration:none;border-radius:999px;font-weight:600">Open ${escapeHtml(link.companyName)} portal</a></p>`,
    )
    .join("");

  const greeting = input.clientName
    ? `Hello ${escapeHtml(input.clientName)},`
    : "Hello,";
  const intro = input.invitedByStaff
    ? input.links.length === 1
      ? `<p>${escapeHtml(input.links[0].companyName)} invited you to their client portal so you can view invoices and estimates in one place.</p>`
      : `<p>You have been invited to a client portal so you can view invoices and estimates in one place.</p>`
    : `<p>Use the secure link${input.links.length > 1 ? "s" : ""} below to open your client portal and view invoices and estimates.</p>`;

  const { data, error } = await resend.emails.send({
    from,
    to: input.to,
    subject:
      input.links.length === 1
        ? input.invitedByStaff
          ? `${input.links[0].companyName} invited you to their client portal`
          : `Your ${input.links[0].companyName} client portal link`
        : "Your Invoice Desk client portal links",
    html: `
      <p>${greeting}</p>
      ${intro}
      ${buttons}
      <p style="color:#666;font-size:13px">This link expires in 30 minutes and can only be used once. If you did not expect this email, you can ignore it.</p>
    `,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data;
}

type SendRetentionEmailInput = {
  to: string;
  companyName: string;
  subject: string;
  message: string;
  /** Human page. Shown in the footer. */
  unsubscribeUrl: string;
  /** One-click endpoint for mail clients. Falls back to unsubscribeUrl. */
  listUnsubscribeUrl?: string;
  replyTo?: string | null;
  /** Resend Idempotency-Key to prevent duplicate sends on retry. */
  idempotencyKey?: string;
};

/** One-off retention / win-back email (not transactional invoice mail). */
export async function sendRetentionEmail(input: SendRetentionEmailInput) {
  const from = getEmailFromAddress();
  const resend = getResend();
  const body = formatPersonalMessage(input.message);
  const company = escapeHtml(input.companyName);

  const { data, error } = await resend.emails.send(
    {
      from,
      to: input.to,
      subject: input.subject,
      ...(sanitizeReplyTo(input.replyTo) ? { replyTo: sanitizeReplyTo(input.replyTo) } : {}),
      headers: {
        "List-Unsubscribe": `<${input.listUnsubscribeUrl ?? input.unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `
      ${body}
      <p style="margin-top:24px">— ${company}</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:28px 0 16px" />
      <p style="color:#6b7280;font-size:12px;line-height:1.5">
        You received this because you are a client of ${company}.
        <a href="${escapeHtml(input.unsubscribeUrl)}">Unsubscribe from updates like this</a>
        (invoice and payment emails are unaffected).
      </p>
    `,
    },
    input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined,
  );

  if (error) {
    throw new Error(error.message);
  }

  return data;
}
