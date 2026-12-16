import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import type { InvoiceStatus } from "@easy-invoice/db";
import {
  requireApiMember,
  requireApiWriter,
  parseJsonBody,
  validationError,
} from "@/lib/api/validation";
import { prisma } from "@/lib/db";
import {
  buildInvoiceTotals,
  documentTotalsPersistFields,
  generateNextInvoiceNumber,
  isUniqueConstraintError,
  listInvoicesForMember,
  resolveClientForInvoice,
  type InvoiceListSortKey,
} from "@/lib/invoice-service";
import { exchangeRateMetaPersistFields } from "@/lib/fx-meta";
import {
  linkTimeEntriesToInvoice,
  releaseTimeEntriesForInvoice,
} from "@/lib/time-tracking/service";
import {
  linkProjectExpensesToInvoice,
} from "@/lib/project-expenses";
import { createInvoiceSchema } from "@/lib/schemas/invoice";
import {
  normalizeCustomFieldDefinitions,
  prepareCustomFieldsForSave,
} from "@/lib/custom-fields";
import { getDefaultTemplateId, getTemplateById } from "@/lib/templates";
import {
  loadInvoiceSnapshot,
  recordDocumentRevision,
} from "@/lib/document-revisions/service";
import {
  syncInvoiceInstallments,
  validateInstallments,
} from "@/lib/invoice-payments";
import {
  assertProFeature,
  assertWithinInvoiceQuota,
  isPlanLimitError,
  planLimitResponse,
} from "@/lib/billing/entitlements";
import { z } from "zod";

const INVOICE_STATUSES = [
  "DRAFT",
  "SENT",
  "VIEWED",
  "PARTIALLY_PAID",
  "PAID",
  "OVERDUE",
  "CANCELLED",
  "CREDITED",
] as const;

const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(["all", ...INVOICE_STATUSES]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().optional(),
  sortKey: z
    .enum(["dueDate", "createdAt", "number", "total", "status", "clientName"])
    .optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});

export async function GET(request: NextRequest) {
  const { member, response } = await requireApiMember();
  if (response) return response;

  const parsed = listQuerySchema.safeParse(
    Object.fromEntries(request.nextUrl.searchParams.entries()),
  );
  if (!parsed.success) return validationError(parsed.error);

  const result = await listInvoicesForMember({
    companyId: member.companyId,
    q: parsed.data.q,
    status: (parsed.data.status as InvoiceStatus | "all" | undefined) ?? "all",
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    sortKey: parsed.data.sortKey as InvoiceListSortKey | undefined,
    sortDir: parsed.data.sortDir,
  });

  return NextResponse.json(result);
}

export async function POST(request: Request) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = createInvoiceSchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  const preparedFields = prepareCustomFieldsForSave(
    normalizeCustomFieldDefinitions(member.company.customFieldDefinitions),
    "invoice",
    parsed.data.customFields,
  );
  if (!preparedFields.ok) {
    return NextResponse.json({ error: preparedFields.error }, { status: 400 });
  }
  const customFields = preparedFields.values;

  const client = await resolveClientForInvoice(member.companyId, parsed.data);
  if (!client) {
    return NextResponse.json({ error: "Client not found" }, { status: 404 });
  }
  if (client.archivedAt) {
    return NextResponse.json(
      { error: "This client is archived. Restore them before creating new work." },
      { status: 409 },
    );
  }

  const projectId = parsed.data.projectId || null;
  if (projectId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: member.companyId },
      select: { id: true, clientId: true },
    });
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (project.clientId && project.clientId !== client.id) {
      return NextResponse.json(
        { error: "Project belongs to a different client" },
        { status: 400 },
      );
    }
  }

  let templateId = parsed.data.templateId;
  if (templateId) {
    const template = await getTemplateById(templateId, member.companyId);
    if (!template) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
  } else {
    templateId = await getDefaultTemplateId(member.companyId);
  }

  const homeCurrency = member.company.currency;
  if (
    parsed.data.currency !== homeCurrency &&
    !(parsed.data.exchangeRate != null && parsed.data.exchangeRate > 0)
  ) {
    return NextResponse.json(
      {
        error:
          "Exchange rate is required when the document currency differs from your company currency",
      },
      { status: 400 },
    );
  }

  const { lineItems, totals, built } = buildInvoiceTotals({
    ...parsed.data,
    taxesProvided: parsed.data.taxes !== undefined,
    homeCurrency,
  });
  const totalsFields = documentTotalsPersistFields(built);

  const installmentError = validateInstallments(parsed.data.installments ?? [], totals.total);
  if (installmentError) {
    return NextResponse.json({ error: installmentError }, { status: 400 });
  }

  try {
    await assertWithinInvoiceQuota(member.companyId, member.company.plan);
    if (parsed.data.installments?.length) {
      assertProFeature(member.company.plan, "payment_plans");
    }
  } catch (error) {
    if (isPlanLimitError(error)) return planLimitResponse(error);
    throw error;
  }

  try {
    const invoice = await prisma.invoice.create({
      data: {
        companyId: member.companyId,
        clientId: client.id,
        projectId,
        templateId: templateId ?? null,
        number: await generateNextInvoiceNumber(member.companyId),
        currency: parsed.data.currency,
        discount: parsed.data.discount,
        ...totalsFields,
        ...exchangeRateMetaPersistFields({
          exchangeRateDate: parsed.data.exchangeRateDate,
          exchangeRateSource: parsed.data.exchangeRateSource,
          exchangeRateLocked: parsed.data.exchangeRateLocked,
        }),
        notes: parsed.data.notes,
        customFields,
        issueDate: parsed.data.issueDate ? new Date(parsed.data.issueDate) : new Date(),
        dueDate: parsed.data.dueDate ? new Date(parsed.data.dueDate) : null,
        items: { create: lineItems },
      },
      include: { items: { orderBy: { sortOrder: "asc" } }, client: true },
    });

    await linkTimeEntriesToInvoice(
      member.companyId,
      invoice.id,
      parsed.data.lineItems.map((item, index) => ({
        sortOrder: item.sortOrder ?? index,
        timeEntryIds: item.timeEntryIds,
      })),
    ).catch(async (error) => {
      await prisma.invoice.delete({ where: { id: invoice.id } });
      throw error;
    });

    await linkProjectExpensesToInvoice(
      member.companyId,
      invoice.id,
      parsed.data.lineItems.map((item, index) => ({
        sortOrder: item.sortOrder ?? index,
        expenseIds: item.expenseIds,
      })),
    ).catch(async (error) => {
      await releaseTimeEntriesForInvoice(invoice.id);
      await prisma.invoice.delete({ where: { id: invoice.id } });
      throw error;
    });

    if (parsed.data.installments?.length) {
      await syncInvoiceInstallments(invoice.id, parsed.data.installments);
    }

    const snapshot = await loadInvoiceSnapshot(member.companyId, invoice.id);
    if (snapshot) {
      await recordDocumentRevision({
        companyId: member.companyId,
        documentType: "INVOICE",
        documentId: invoice.id,
        memberId: member.id,
        source: "CREATE",
        snapshot,
        summary: "Document created",
      });
    }

    return NextResponse.json({ invoice }, { status: 201 });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return NextResponse.json({ error: "Invoice number conflict, please retry" }, { status: 409 });
    }
    if (
      error instanceof Error &&
      (error.message.includes("no longer available to bill") ||
        error.message.includes("cannot be billed on this invoice"))
    ) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
}
