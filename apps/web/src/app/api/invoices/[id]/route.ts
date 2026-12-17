import { NextResponse } from "next/server";
import {
  requireApiMember,
  requireApiWriter,
  requireApiDocumentDeleter,
  parseJsonBody,
  validationError,
} from "@/lib/api/validation";
import { recordAuditEvent } from "@/lib/audit/service";
import { AuditAction, AuditCategory, prisma } from "@/lib/db";
import {
  buildInvoiceTotals,
  canTransitionInvoiceStatus,
  documentTotalsPersistFields,
  resolveClientForInvoice,
} from "@/lib/invoice-service";
import { exchangeRateMetaPersistFields } from "@/lib/fx-meta";
import { getInvoiceForMember } from "@/lib/invoices";
import { normalizeAppliedTaxes } from "@/lib/tax-rates";
import { releaseTimeEntriesForInvoice, linkTimeEntriesToInvoice } from "@/lib/time-tracking/service";
import {
  linkProjectExpensesToInvoice,
  releaseProjectExpensesForInvoice,
} from "@/lib/project-expenses";
import { updateInvoiceSchema } from "@/lib/schemas/invoice";
import {
  normalizeCustomFieldDefinitions,
  prepareCustomFieldsForSave,
} from "@/lib/custom-fields";
import { getTemplateById } from "@/lib/templates";
import {
  loadInvoiceSnapshot,
  recordInvoiceContentRevision,
} from "@/lib/document-revisions/service";
import {
  buildInvoicePaymentSummary,
  syncInvoiceInstallments,
  validateInstallments,
} from "@/lib/invoice-payments";
import { detachInvoicePaymentQr } from "@/lib/invoice-payment-qr";
import {
  assertProFeature,
  isPlanLimitError,
  planLimitResponse,
} from "@/lib/billing/entitlements";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiMember();
  if (response) return response;

  const { id } = await context.params;
  const invoice = await getInvoiceForMember(id, member.companyId);
  if (!invoice) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json({ invoice });
}

export async function PATCH(request: Request, context: RouteContext) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const { id } = await context.params;
  const existing = await getInvoiceForMember(id, member.companyId);
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = updateInvoiceSchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  const data = parsed.data;
  const beforeSnapshot = await loadInvoiceSnapshot(member.companyId, id);

  if (data.status === "PAID") {
    const paymentSummary = buildInvoicePaymentSummary({
      total: existing.total,
      dueDate: existing.dueDate,
      payments: existing.payments ?? [],
      creditNotes: existing.creditNotes ?? [],
      lateFees: existing.lateFees ?? [],
      installments: existing.installments ?? [],
    });
    if (paymentSummary.balanceDue > 0.001) {
      return NextResponse.json(
        { error: "Record a payment for the remaining balance instead of marking as paid" },
        { status: 400 },
      );
    }
  }

  if (data.status && !canTransitionInvoiceStatus(existing.status, data.status)) {
    return NextResponse.json(
      { error: `Cannot change status from ${existing.status} to ${data.status}` },
      { status: 400 },
    );
  }

  if (data.templateId) {
    const template = await getTemplateById(data.templateId, member.companyId);
    if (!template) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
  }

  let clientId = existing.clientId;
  if (data.clientName) {
    const client = await resolveClientForInvoice(member.companyId, {
      clientId: data.clientId,
      clientName: data.clientName,
      clientEmail: data.clientEmail,
      clientPhone: data.clientPhone,
      clientAddress: data.clientAddress,
    });
    if (!client) {
      return NextResponse.json({ error: "Client not found" }, { status: 404 });
    }
    clientId = client.id;
    if (data.clientEmail && client.id) {
      await prisma.client.update({
        where: { id: client.id },
        data: { email: data.clientEmail },
      });
    }
  } else if (data.clientEmail && existing.clientId) {
    await prisma.client.update({
      where: { id: existing.clientId },
      data: { email: data.clientEmail },
    });
  }

  let projectId = existing.projectId;
  if (data.projectId !== undefined) {
    if (data.projectId) {
      const project = await prisma.project.findFirst({
        where: { id: data.projectId, companyId: member.companyId },
        select: { id: true, clientId: true },
      });
      if (!project) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      const effectiveClientId = clientId ?? existing.clientId;
      if (project.clientId && effectiveClientId && project.clientId !== effectiveClientId) {
        return NextResponse.json(
          { error: "Project belongs to a different client" },
          { status: 400 },
        );
      }
      projectId = project.id;
    } else {
      projectId = null;
    }
  }

  const hasLineItems = data.lineItems && data.lineItems.length > 0;
  let totalsUpdate: ReturnType<typeof documentTotalsPersistFields> | null = null;

  const rateLocked =
    data.exchangeRateLocked !== undefined
      ? data.exchangeRateLocked
      : existing.exchangeRateLocked;
  if (
    existing.exchangeRateLocked &&
    rateLocked !== false &&
    data.exchangeRate !== undefined &&
    data.exchangeRate !==
      (existing.exchangeRate != null ? Number(existing.exchangeRate) : null)
  ) {
    return NextResponse.json(
      { error: "Exchange rate is locked. Unlock it before changing the rate." },
      { status: 400 },
    );
  }

  if (
    hasLineItems &&
    data.lineItems &&
    data.currency &&
    data.taxRate !== undefined &&
    data.discount !== undefined
  ) {
    const exchangeRate =
      data.exchangeRate !== undefined
        ? data.exchangeRate
        : existing.exchangeRate != null
          ? Number(existing.exchangeRate)
          : null;
    if (
      data.currency !== member.company.currency &&
      !(exchangeRate != null && exchangeRate > 0)
    ) {
      return NextResponse.json(
        {
          error:
            "Exchange rate is required when the document currency differs from your company currency",
        },
        { status: 400 },
      );
    }

    const { lineItems, built } = buildInvoiceTotals({
      lineItems: data.lineItems,
      taxRate: data.taxRate,
      taxes: data.taxes ?? normalizeAppliedTaxes(existing.taxes),
      taxesProvided: data.taxes !== undefined,
      taxInclusive:
        data.taxInclusive !== undefined
          ? data.taxInclusive
          : existing.taxInclusive,
      taxCompound:
        data.taxCompound !== undefined
          ? data.taxCompound
          : existing.taxCompound,
      exchangeRate,
      discount: data.discount,
      currency: data.currency,
      homeCurrency: member.company.currency,
    });
    totalsUpdate = documentTotalsPersistFields(built);

    await releaseTimeEntriesForInvoice(id);
    await releaseProjectExpensesForInvoice(id);
    await prisma.invoiceLineItem.deleteMany({ where: { invoiceId: id } });
    await prisma.invoiceLineItem.createMany({
      data: lineItems.map((item) => ({
        invoiceId: id,
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        amount: item.amount,
        taxable: item.taxable,
        sortOrder: item.sortOrder,
        sectionTitle: item.sectionTitle ?? null,
        sectionSortOrder: item.sectionSortOrder ?? 0,
      })),
    });

    // Always re-link after release unless the invoice is cancelled/credited.
    // Skipping this for sent invoices previously left hours unbilled while still on the invoice.
    const nextStatus = data.status ?? existing.status;
    if (nextStatus !== "CANCELLED" && nextStatus !== "CREDITED") {
      try {
        await linkTimeEntriesToInvoice(
          member.companyId,
          id,
          data.lineItems.map((item, index) => ({
            sortOrder: item.sortOrder ?? index,
            timeEntryIds: item.timeEntryIds,
          })),
        );
        await linkProjectExpensesToInvoice(
          member.companyId,
          id,
          data.lineItems.map((item, index) => ({
            sortOrder: item.sortOrder ?? index,
            expenseIds: item.expenseIds,
          })),
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "One or more time entries or expenses could not be linked";
        return NextResponse.json({ error: message }, { status: 409 });
      }
    }
  }

  const nextTotal =
    totalsUpdate?.total !== undefined ? totalsUpdate.total : Number(existing.total);
  if (data.installments !== undefined) {
    if (existing.status !== "DRAFT") {
      return NextResponse.json(
        { error: "Payment schedule can only be edited on draft invoices" },
        { status: 400 },
      );
    }
    if ((existing.payments?.length ?? 0) > 0) {
      return NextResponse.json(
        { error: "Cannot change the payment schedule after payments have been recorded" },
        { status: 400 },
      );
    }
    const installmentError = validateInstallments(data.installments, nextTotal);
    if (installmentError) {
      return NextResponse.json({ error: installmentError }, { status: 400 });
    }
    if (data.installments.length > 0) {
      try {
        assertProFeature(member.company.plan, "payment_plans");
      } catch (error) {
        if (isPlanLimitError(error)) return planLimitResponse(error);
        throw error;
      }
    }
  }

  let customFieldsUpdate: Record<string, string> | undefined;
  if (data.customFields !== undefined) {
    const prepared = prepareCustomFieldsForSave(
      normalizeCustomFieldDefinitions(member.company.customFieldDefinitions),
      "invoice",
      data.customFields,
      { previousValues: existing.customFields },
    );
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: 400 });
    }
    customFieldsUpdate = prepared.values;
  }

  const invoice = await prisma.invoice.update({
    where: { id },
    data: {
      ...(data.status !== undefined && { status: data.status }),
      ...(data.notes !== undefined && { notes: data.notes }),
      ...(customFieldsUpdate !== undefined && { customFields: customFieldsUpdate }),
      ...(data.dueDate !== undefined && {
        dueDate: data.dueDate ? new Date(data.dueDate) : null,
      }),
      ...(data.templateId !== undefined && { templateId: data.templateId }),
      ...(data.currency !== undefined && { currency: data.currency }),
      ...(data.taxRate !== undefined && !totalsUpdate && { taxRate: data.taxRate }),
      ...(data.taxes !== undefined && !totalsUpdate && { taxes: data.taxes }),
      ...(data.taxInclusive !== undefined && !totalsUpdate && {
        taxInclusive: data.taxInclusive,
      }),
      ...(data.taxCompound !== undefined && !totalsUpdate && {
        taxCompound: data.taxCompound,
      }),
      ...(data.exchangeRate !== undefined && !totalsUpdate && {
        exchangeRate: data.exchangeRate,
      }),
      ...exchangeRateMetaPersistFields({
        exchangeRateDate: data.exchangeRateDate,
        exchangeRateSource: data.exchangeRateSource,
        exchangeRateLocked: data.exchangeRateLocked,
      }),
      ...(data.discount !== undefined && !totalsUpdate && { discount: data.discount }),
      ...(data.issueDate !== undefined && {
        issueDate: data.issueDate ? new Date(data.issueDate) : existing.issueDate,
      }),
      ...(clientId !== undefined && { clientId }),
      ...(data.projectId !== undefined && { projectId }),
      ...(totalsUpdate ?? {}),
      ...(data.status === "PAID" && { paidAt: new Date() }),
      ...(data.status === "SENT" && !existing.sentAt && { sentAt: new Date() }),
      ...(data.remindersPaused !== undefined && { remindersPaused: data.remindersPaused }),
    },
    include: {
      client: true,
      items: { orderBy: { sortOrder: "asc" } },
      company: true,
      template: true,
      payments: { orderBy: { paidAt: "desc" } },
      installments: { orderBy: { sortOrder: "asc" } },
    },
  });

  if (data.installments !== undefined) {
    await syncInvoiceInstallments(id, data.installments);
  }

  const refreshed = await getInvoiceForMember(id, member.companyId);

  const afterSnapshot = await loadInvoiceSnapshot(member.companyId, id);
  if (afterSnapshot) {
    await recordInvoiceContentRevision(
      member.companyId,
      id,
      member.id,
      beforeSnapshot,
      afterSnapshot,
    );
  }

  if (
    (data.status === "PAID" || data.status === "CANCELLED" || data.status === "CREDITED") &&
    existing.status !== data.status
  ) {
    const { resolveFollowUpsForInvoice } = await import("@/lib/follow-ups/service");
    await resolveFollowUpsForInvoice(member.companyId, id).catch(() => undefined);
  }

  if (
    (data.status === "CANCELLED" || data.status === "CREDITED") &&
    existing.status !== data.status
  ) {
    await releaseTimeEntriesForInvoice(id);
    await releaseProjectExpensesForInvoice(id);
  }

  return NextResponse.json({ invoice: refreshed });
}

export async function DELETE(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiDocumentDeleter();
  if (response) return response;

  const { id } = await context.params;
  const existing = await getInvoiceForMember(id, member.companyId);
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  await releaseTimeEntriesForInvoice(id);
  await releaseProjectExpensesForInvoice(id);
  await detachInvoicePaymentQr(id, member.companyId);
  await prisma.invoice.delete({ where: { id } });

  await recordAuditEvent({
    companyId: member.companyId,
    memberId: member.id,
    category: AuditCategory.DOCUMENT,
    action: AuditAction.INVOICE_DELETED,
    summary: `Deleted invoice ${existing.number}`,
    entityType: "invoice",
    entityId: id,
    metadata: {
      number: existing.number,
      status: existing.status,
      clientName: existing.client?.name ?? null,
    },
  });

  return NextResponse.json({ success: true });
}
