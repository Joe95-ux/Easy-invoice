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
  buildEstimateTotals,
  canTransitionEstimateStatus,
  resolveClientForEstimate,
} from "@/lib/estimate-service";
import { documentTotalsPersistFields } from "@/lib/invoice-service";
import { exchangeRateMetaPersistFields } from "@/lib/fx-meta";
import { getEstimateForMember } from "@/lib/estimates";
import { normalizeAppliedTaxes } from "@/lib/tax-rates";
import { updateEstimateSchema } from "@/lib/schemas/estimate";
import {
  normalizeCustomFieldDefinitions,
  prepareCustomFieldsForSave,
} from "@/lib/custom-fields";
import { getTemplateById } from "@/lib/templates";
import {
  loadEstimateSnapshot,
  recordEstimateContentRevision,
} from "@/lib/document-revisions/service";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiMember();
  if (response) return response;

  const { id } = await context.params;
  const estimate = await getEstimateForMember(id, member.companyId);
  if (!estimate) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json({ estimate });
}

export async function PATCH(request: Request, context: RouteContext) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const { id } = await context.params;
  const existing = await getEstimateForMember(id, member.companyId);
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = updateEstimateSchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  const data = parsed.data;
  const beforeSnapshot = await loadEstimateSnapshot(member.companyId, id);

  if (data.status && !canTransitionEstimateStatus(existing.status, data.status)) {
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
    const clientData = {
      clientId: data.clientId,
      clientName: data.clientName,
      clientEmail: data.clientEmail,
      clientPhone: data.clientPhone,
      clientAddress: data.clientAddress,
    };
    const client = await resolveClientForEstimate(member.companyId, clientData);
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

    const { lineItems, built } = buildEstimateTotals({
      currency: data.currency,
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
      lineItems: data.lineItems,
      homeCurrency: member.company.currency,
    });
    totalsUpdate = documentTotalsPersistFields(built);

    await prisma.estimateLineItem.deleteMany({ where: { estimateId: id } });
    await prisma.estimateLineItem.createMany({
      data: lineItems.map((item) => ({
        estimateId: id,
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
  }

  let customFieldsUpdate: Record<string, string> | undefined;
  if (data.customFields !== undefined) {
    const prepared = prepareCustomFieldsForSave(
      normalizeCustomFieldDefinitions(member.company.customFieldDefinitions),
      "estimate",
      data.customFields,
      { previousValues: existing.customFields },
    );
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: 400 });
    }
    customFieldsUpdate = prepared.values;
  }

  const estimate = await prisma.estimate.update({
    where: { id },
    data: {
      ...(data.status !== undefined && { status: data.status }),
      ...(data.scope !== undefined && { scope: data.scope }),
      ...(data.notes !== undefined && { notes: data.notes }),
      ...(customFieldsUpdate !== undefined && { customFields: customFieldsUpdate }),
      ...(data.validUntil !== undefined && {
        validUntil: data.validUntil ? new Date(data.validUntil) : null,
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
      ...(data.remindersPaused !== undefined && { remindersPaused: data.remindersPaused }),
      ...(totalsUpdate ?? {}),
      ...(data.status === "ACCEPTED" && {
        acceptedAt: existing.acceptedAt ?? new Date(),
        acceptanceMethod: existing.acceptanceMethod ?? "STAFF_MARKED",
      }),
      ...(data.status === "SENT" && !existing.sentAt && { sentAt: new Date() }),
    },
    include: {
      client: true,
      items: { orderBy: { sortOrder: "asc" } },
      company: true,
      template: true,
    },
  });

  if (
    (data.status === "ACCEPTED" || data.status === "CANCELLED" || data.status === "DECLINED") &&
    existing.status !== data.status
  ) {
    const { resolveFollowUpsForEstimate } = await import("@/lib/follow-ups/service");
    await resolveFollowUpsForEstimate(member.companyId, id, {
      onlyAuto: data.status === "DECLINED",
    }).catch(() => undefined);
  }

  if (data.status === "ACCEPTED" && existing.status !== "ACCEPTED") {
    const { maybeCreateProjectFromAcceptedEstimate } = await import("@/lib/projects");
    await maybeCreateProjectFromAcceptedEstimate(member.companyId, id).catch(() => undefined);
  }

  const afterSnapshot = await loadEstimateSnapshot(member.companyId, id);
  if (afterSnapshot) {
    await recordEstimateContentRevision(
      member.companyId,
      id,
      member.id,
      beforeSnapshot,
      afterSnapshot,
    );
  }

  return NextResponse.json({ estimate });
}

export async function DELETE(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiDocumentDeleter();
  if (response) return response;

  const { id } = await context.params;
  const existing = await getEstimateForMember(id, member.companyId);
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  await prisma.estimate.delete({ where: { id } });

  await recordAuditEvent({
    companyId: member.companyId,
    memberId: member.id,
    category: AuditCategory.DOCUMENT,
    action: AuditAction.ESTIMATE_DELETED,
    summary: `Deleted estimate ${existing.number}`,
    entityType: "estimate",
    entityId: id,
    metadata: {
      number: existing.number,
      status: existing.status,
      clientName: existing.client?.name ?? null,
    },
  });

  return NextResponse.json({ success: true });
}
