import type { EstimateStatus, InvoiceStatus } from "@easy-invoice/db";
import { prisma } from "@/lib/db";
import { CREDIT_NOTE_INCLUDE } from "@/lib/credit-notes";
import { generatePublicToken } from "@/lib/document-tokens";
import { recordDocumentRevision } from "@/lib/document-revisions/service";
import { isEmailConfigured, sendEstimateAcceptedEmail } from "@/lib/email";
import { createNotification } from "@/lib/notifications/service";
import { isEstimatePastValidUntil, expireEstimateIfPastValidUntil } from "@/lib/reminders/estimate-service";

const INVOICE_INCLUDE = {
  client: true,
  company: true,
  template: true,
  project: { select: { id: true, name: true } },
  items: { orderBy: { sortOrder: "asc" as const } },
  payments: { orderBy: { paidAt: "desc" as const } },
  creditNotes: {
    where: { status: "ISSUED" as const },
    select: { id: true, total: true, status: true, number: true },
  },
  lateFees: { select: { amount: true } },
  installments: { orderBy: { sortOrder: "asc" as const } },
} as const;

const ESTIMATE_INCLUDE = {
  client: true,
  company: true,
  template: true,
  project: { select: { id: true, name: true } },
  items: { orderBy: { sortOrder: "asc" as const } },
  convertedInvoice: { select: { id: true, number: true } },
} as const;

export async function ensureInvoicePublicToken(invoiceId: string, companyId: string) {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, companyId },
    select: { id: true, publicToken: true },
  });
  if (!invoice) return null;

  if (invoice.publicToken) return invoice.publicToken;

  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generatePublicToken();
    try {
      const updated = await prisma.invoice.update({
        where: { id: invoiceId },
        data: { publicToken: token },
        select: { publicToken: true },
      });
      return updated.publicToken;
    } catch {
      // Unique collision — retry
    }
  }

  return null;
}

export async function ensureEstimatePublicToken(estimateId: string, companyId: string) {
  const estimate = await prisma.estimate.findFirst({
    where: { id: estimateId, companyId },
    select: { id: true, publicToken: true },
  });
  if (!estimate) return null;

  if (estimate.publicToken) return estimate.publicToken;

  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generatePublicToken();
    try {
      const updated = await prisma.estimate.update({
        where: { id: estimateId },
        data: { publicToken: token },
        select: { publicToken: true },
      });
      return updated.publicToken;
    } catch {
      // Unique collision — retry
    }
  }

  return null;
}

export async function getInvoiceByPublicToken(token: string) {
  return prisma.invoice.findUnique({
    where: { publicToken: token },
    include: INVOICE_INCLUDE,
  });
}

export async function ensureCreditNotePublicToken(creditNoteId: string, companyId: string) {
  const note = await prisma.creditNote.findFirst({
    where: { id: creditNoteId, companyId },
    select: { id: true, publicToken: true },
  });
  if (!note) return null;
  if (note.publicToken) return note.publicToken;

  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generatePublicToken();
    try {
      const updated = await prisma.creditNote.update({
        where: { id: creditNoteId },
        data: { publicToken: token },
        select: { publicToken: true },
      });
      return updated.publicToken;
    } catch {
      // Unique collision — retry
    }
  }
  return null;
}

export async function ensureStatementPublicToken(statementId: string, companyId: string) {
  const statement = await prisma.clientStatement.findFirst({
    where: { id: statementId, companyId },
    select: { id: true, publicToken: true },
  });
  if (!statement) return null;
  if (statement.publicToken) return statement.publicToken;

  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generatePublicToken();
    try {
      const updated = await prisma.clientStatement.update({
        where: { id: statementId },
        data: { publicToken: token },
        select: { publicToken: true },
      });
      return updated.publicToken;
    } catch {
      // Unique collision — retry
    }
  }
  return null;
}

export async function getCreditNoteByPublicToken(token: string) {
  return prisma.creditNote.findUnique({
    where: { publicToken: token },
    include: CREDIT_NOTE_INCLUDE,
  });
}

export async function getEstimateByPublicToken(token: string) {
  const estimate = await prisma.estimate.findUnique({
    where: { publicToken: token },
    include: ESTIMATE_INCLUDE,
  });
  if (!estimate) return null;

  if (
    (estimate.status === "SENT" || estimate.status === "VIEWED") &&
    isEstimatePastValidUntil(estimate.validUntil)
  ) {
    await expireEstimateIfPastValidUntil(estimate.id);
    return prisma.estimate.findUnique({
      where: { id: estimate.id },
      include: ESTIMATE_INCLUDE,
    });
  }

  return estimate;
}

export async function markInvoiceViewed(invoiceId: string, currentStatus: InvoiceStatus) {
  const existing = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { companyId: true, viewedAt: true, client: { select: { name: true } } },
  });
  if (!existing || existing.viewedAt) {
    return prisma.invoice.findUnique({ where: { id: invoiceId } });
  }

  const now = new Date();
  const data: { viewedAt: Date; status?: InvoiceStatus } = { viewedAt: now };

  if (currentStatus === "SENT") {
    data.status = "VIEWED";
  }

  const updated = await prisma.invoice.update({
    where: { id: invoiceId },
    data,
  });

  const clientName = existing.client?.name ?? "Client";

  await recordDocumentRevision({
    companyId: existing.companyId,
    documentType: "INVOICE",
    documentId: invoiceId,
    source: "VIEWED",
    summary: `Viewed by ${clientName}`,
    metadata: {
      actorName: clientName,
      viewedAt: now.toISOString(),
    },
  });

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { number: true },
  });
  const memberIds = await getCompanyMemberIds(existing.companyId);
  await createNotification({
    companyId: existing.companyId,
    recipientMemberIds: memberIds,
    type: "CLIENT_VIEWED_INVOICE",
    title: `${clientName} viewed invoice`,
    body: `Invoice ${invoice?.number ?? ""} was viewed by ${clientName}`,
    linkUrl: `/invoices/${invoiceId}`,
  }).catch(() => undefined);

  return updated;
}

export async function markEstimateViewed(estimateId: string, currentStatus: EstimateStatus) {
  const existing = await prisma.estimate.findUnique({
    where: { id: estimateId },
    select: { companyId: true, viewedAt: true, client: { select: { name: true } } },
  });
  if (!existing || existing.viewedAt) {
    return prisma.estimate.findUnique({ where: { id: estimateId } });
  }

  const now = new Date();
  const data: { viewedAt: Date; status?: EstimateStatus } = { viewedAt: now };

  if (currentStatus === "SENT") {
    data.status = "VIEWED";
  }

  const updated = await prisma.estimate.update({
    where: { id: estimateId },
    data,
  });

  const clientName = existing.client?.name ?? "Client";

  await recordDocumentRevision({
    companyId: existing.companyId,
    documentType: "ESTIMATE",
    documentId: estimateId,
    source: "VIEWED",
    summary: `Viewed by ${clientName}`,
    metadata: {
      actorName: clientName,
      viewedAt: now.toISOString(),
    },
  });

  const estimate = await prisma.estimate.findUnique({
    where: { id: estimateId },
    select: { number: true },
  });
  const memberIds = await getCompanyMemberIds(existing.companyId);
  await createNotification({
    companyId: existing.companyId,
    recipientMemberIds: memberIds,
    type: "CLIENT_VIEWED_ESTIMATE",
    title: `${clientName} viewed estimate`,
    body: `Estimate ${estimate?.number ?? ""} was viewed by ${clientName}`,
    linkUrl: `/estimates/${estimateId}`,
  }).catch(() => undefined);

  return updated;
}

export async function respondToPublicEstimate(
  token: string,
  action: "accept" | "decline",
  evidence?: {
    signerName?: string;
    signatureDataUrl?: string;
    ip?: string | null;
    userAgent?: string | null;
  },
) {
  const estimate = await getEstimateByPublicToken(token);
  if (!estimate) return null;

  if (["ACCEPTED", "DECLINED", "CANCELLED", "EXPIRED"].includes(estimate.status)) {
    return { estimate, error: "already_responded" as const };
  }

  if (isEstimatePastValidUntil(estimate.validUntil)) {
    await expireEstimateIfPastValidUntil(estimate.id);
    const expired = await prisma.estimate.findUnique({
      where: { id: estimate.id },
      include: ESTIMATE_INCLUDE,
    });
    return { estimate: expired!, error: "expired" as const };
  }

  const status = action === "accept" ? "ACCEPTED" : "DECLINED";
  const acceptanceMethod =
    action === "accept"
      ? evidence?.signatureDataUrl
        ? "DRAWN"
        : "TYPED"
      : undefined;

  const updated = await prisma.estimate.update({
    where: { id: estimate.id },
    data: {
      status,
      ...(action === "accept" && {
        acceptedAt: new Date(),
        signerName: evidence?.signerName?.trim() || null,
        signatureDataUrl: evidence?.signatureDataUrl || null,
        acceptedIp: evidence?.ip || null,
        acceptedUserAgent: evidence?.userAgent || null,
        acceptanceMethod,
      }),
    },
    include: ESTIMATE_INCLUDE,
  });

  const { resolveFollowUpsForEstimate } = await import("@/lib/follow-ups/service");
  await resolveFollowUpsForEstimate(estimate.companyId, estimate.id, {
    onlyAuto: action === "decline",
  }).catch(() => undefined);

  if (action === "accept") {
    const { maybeCreateProjectFromAcceptedEstimate } = await import("@/lib/projects");
    await maybeCreateProjectFromAcceptedEstimate(estimate.companyId, estimate.id).catch(
      () => undefined,
    );
  }

  const clientName = evidence?.signerName?.trim() || estimate.client?.name || "Client";
  const memberIds = await getCompanyMemberIds(estimate.companyId);
  const verb = action === "accept" ? "accepted" : "declined";
  await createNotification({
    companyId: estimate.companyId,
    recipientMemberIds: memberIds,
    type: action === "accept" ? "ESTIMATE_ACCEPTED" : "ESTIMATE_DECLINED",
    title: `Estimate ${verb}`,
    body:
      action === "accept"
        ? `${clientName} signed and accepted estimate ${estimate.number}`
        : `${clientName} declined estimate ${estimate.number}`,
    linkUrl: `/estimates/${estimate.id}`,
  }).catch(() => undefined);

  await recordDocumentRevision({
    companyId: estimate.companyId,
    documentType: "ESTIMATE",
    documentId: estimate.id,
    source: "STATUS",
    summary:
      action === "accept"
        ? `Signed & accepted by ${clientName}`
        : `Declined by client`,
    metadata: {
      action,
      ...(action === "accept" && {
        signerName: evidence?.signerName?.trim() || null,
        acceptanceMethod,
        hasSignature: Boolean(evidence?.signatureDataUrl),
        ip: evidence?.ip || null,
      }),
    },
  }).catch(() => undefined);

  if (action === "accept" && estimate.client?.email && isEmailConfigured()) {
    void sendClientAcceptanceConfirmation({
      estimateId: estimate.id,
      companyId: estimate.companyId,
      companyName: estimate.company.name,
      estimateNumber: estimate.number,
      to: estimate.client.email,
      signerName: clientName,
      publicToken: estimate.publicToken,
    });
  }

  return { estimate: updated, error: null };
}

async function sendClientAcceptanceConfirmation(input: {
  estimateId: string;
  companyId: string;
  companyName: string;
  estimateNumber: string;
  to: string;
  signerName: string;
  publicToken: string | null;
}) {
  try {
    const { getAppOrigin } = await import("@/lib/app-url");
    const { publicDocumentUrl } = await import("@/lib/document-tokens");
    const { generateEstimatePdfBuffer } = await import("@/lib/estimate-service");
    const pdf = await generateEstimatePdfBuffer(input.estimateId, input.companyId);
    const origin = await getAppOrigin();
    const token = input.publicToken ?? (await ensureEstimatePublicToken(input.estimateId, input.companyId));
    await sendEstimateAcceptedEmail({
      to: input.to,
      companyName: input.companyName,
      estimateNumber: input.estimateNumber,
      signerName: input.signerName,
      viewUrl: token ? publicDocumentUrl(origin, "estimate", token) : undefined,
      pdfBuffer: pdf?.pdfBuffer,
    });
  } catch {
    // Non-blocking — staff notification already succeeded
  }
}

async function getCompanyMemberIds(companyId: string): Promise<string[]> {
  const members = await prisma.companyMember.findMany({
    where: { companyId },
    select: { id: true },
  });
  return members.map((m) => m.id);
}
