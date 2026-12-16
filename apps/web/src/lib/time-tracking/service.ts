import { prisma } from "@/lib/db";
import type { TimeEntryInput } from "@/lib/schemas/time-entry";
import { hoursToMinutes } from "@/lib/time-tracking/format";
import { resolveHourlyRate } from "@/lib/time-tracking/resolve-hourly-rate";

export async function getTimeEntriesForCompany(
  companyId: string,
  options?: {
    clientId?: string;
    projectId?: string;
    ids?: string[];
    unbilledOnly?: boolean;
    billableOnly?: boolean;
    limit?: number;
  },
) {
  return prisma.timeEntry.findMany({
    where: {
      companyId,
      ...(options?.clientId && { clientId: options.clientId }),
      ...(options?.projectId && { projectId: options.projectId }),
      ...(options?.ids?.length && { id: { in: options.ids } }),
      ...(options?.unbilledOnly && { invoicedAt: null, billable: true }),
      ...(options?.billableOnly && { billable: true }),
    },
    include: {
      client: { select: { id: true, name: true } },
      project: { select: { id: true, name: true } },
      invoice: { select: { id: true, number: true } },
      member: { select: { id: true, name: true, email: true } },
    },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    ...(options?.ids?.length
      ? {}
      : { take: options?.limit ?? 200 }),
  });
}

export async function getUnbilledTimeEntriesForClient(companyId: string, clientId: string) {
  return getTimeEntriesForCompany(companyId, {
    clientId,
    unbilledOnly: true,
    billableOnly: true,
  });
}

async function resolveClientAndProject(
  companyId: string,
  input: { clientId?: string | null; projectId?: string | null },
) {
  let clientId = input.clientId || null;
  let projectId = input.projectId || null;

  if (projectId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { id: true, clientId: true },
    });
    if (!project) {
      throw new Error("Project not found");
    }
    if (!clientId && project.clientId) {
      clientId = project.clientId;
    }
    if (clientId && project.clientId && project.clientId !== clientId) {
      throw new Error("Selected project belongs to a different client");
    }
  }

  if (clientId) {
    const client = await prisma.client.findFirst({
      where: { id: clientId, companyId },
      select: { id: true, archivedAt: true },
    });
    if (!client) {
      throw new Error("Client not found");
    }
    if (client.archivedAt) {
      throw new Error("This client is archived. Restore them before logging time.");
    }
  }

  return { clientId, projectId };
}

function parseCalendarDate(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid date");
  }
  return date;
}

export async function createTimeEntry(
  companyId: string,
  memberId: string,
  input: TimeEntryInput,
) {
  const { clientId, projectId } = await resolveClientAndProject(companyId, input);

  const hourlyRate = await resolveHourlyRate(companyId, {
    clientId,
    explicitRate: input.hourlyRate,
  });

  return prisma.timeEntry.create({
    data: {
      companyId,
      memberId,
      clientId,
      projectId,
      description: input.description.trim(),
      date: parseCalendarDate(input.date),
      durationMinutes: hoursToMinutes(input.hours),
      hourlyRate,
      billable: input.billable,
    },
    include: {
      client: { select: { id: true, name: true } },
      project: { select: { id: true, name: true } },
      invoice: { select: { id: true, number: true } },
      member: { select: { id: true, name: true, email: true } },
    },
  });
}

export async function updateTimeEntry(
  companyId: string,
  entryId: string,
  input: Partial<TimeEntryInput>,
) {
  const existing = await prisma.timeEntry.findFirst({
    where: { id: entryId, companyId },
  });
  if (!existing) {
    throw new Error("Not found");
  }
  if (existing.invoicedAt) {
    throw new Error("Billed time entries cannot be edited");
  }

  const nextClientId =
    input.clientId !== undefined ? input.clientId || null : existing.clientId;
  const nextProjectId =
    input.projectId !== undefined ? input.projectId || null : existing.projectId;

  const { clientId, projectId } = await resolveClientAndProject(companyId, {
    clientId: nextClientId,
    projectId: nextProjectId,
  });

  let resolvedRate: number | undefined;
  if (input.hourlyRate !== undefined) {
    resolvedRate =
      input.hourlyRate === null
        ? await resolveHourlyRate(companyId, { clientId, explicitRate: null })
        : input.hourlyRate;
  }

  return prisma.timeEntry.update({
    where: { id: entryId },
    data: {
      clientId,
      projectId,
      ...(input.description !== undefined && { description: input.description.trim() }),
      ...(input.date !== undefined && { date: parseCalendarDate(input.date) }),
      ...(input.hours !== undefined && { durationMinutes: hoursToMinutes(input.hours) }),
      ...(resolvedRate !== undefined && { hourlyRate: resolvedRate }),
      ...(input.billable !== undefined && { billable: input.billable }),
    },
    include: {
      client: { select: { id: true, name: true } },
      project: { select: { id: true, name: true } },
      invoice: { select: { id: true, number: true } },
      member: { select: { id: true, name: true, email: true } },
    },
  });
}

type LineItemTimeLink = {
  sortOrder: number;
  timeEntryIds?: string[];
};

export async function linkTimeEntriesToInvoice(
  companyId: string,
  invoiceId: string,
  lineItems: LineItemTimeLink[],
) {
  const links = lineItems
    .map((item, index) => ({
      sortOrder: item.sortOrder ?? index,
      timeEntryIds: item.timeEntryIds ?? [],
    }))
    .filter((item) => item.timeEntryIds.length > 0);

  if (links.length === 0) return;

  await prisma.$transaction(async (tx) => {
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, companyId },
      select: { clientId: true, projectId: true },
    });
    if (!invoice) throw new Error("Invoice not found");

    const allEntryIds = [...new Set(links.flatMap((item) => item.timeEntryIds))];
    const entries = await tx.timeEntry.findMany({
      where: {
        id: { in: allEntryIds },
        companyId,
        invoicedAt: null,
        billable: true,
        ...(invoice.clientId ? { clientId: invoice.clientId } : {}),
        ...(invoice.projectId
          ? {
              OR: [{ projectId: invoice.projectId }, { projectId: null }],
            }
          : {}),
      },
      select: { id: true, projectId: true },
    });

    if (entries.length !== allEntryIds.length) {
      throw new Error("One or more time entries are no longer available to bill");
    }

    if (invoice.projectId) {
      const foreign = entries.find(
        (entry) => entry.projectId && entry.projectId !== invoice.projectId,
      );
      if (foreign) {
        throw new Error("Time entries from another project cannot be billed on this invoice");
      }
    }

    const invoiceItems = await tx.invoiceLineItem.findMany({
      where: { invoiceId },
      orderBy: { sortOrder: "asc" },
      select: { id: true, sortOrder: true },
    });

    const now = new Date();
    let linkedCount = 0;

    for (const link of links) {
      const lineItem = invoiceItems.find((item) => item.sortOrder === link.sortOrder);
      if (!lineItem) continue;

      const result = await tx.timeEntry.updateMany({
        where: {
          id: { in: link.timeEntryIds },
          companyId,
          invoicedAt: null,
          ...(invoice.projectId
            ? {
                OR: [{ projectId: invoice.projectId }, { projectId: null }],
              }
            : {}),
        },
        data: {
          invoiceId,
          invoiceLineItemId: lineItem.id,
          invoicedAt: now,
          // Only stamp project when entry has none — never reassign another project.
          ...(invoice.projectId ? { projectId: invoice.projectId } : {}),
        },
      });
      linkedCount += result.count;
    }

    if (linkedCount !== allEntryIds.length) {
      throw new Error("One or more time entries are no longer available to bill");
    }
  });
}

export async function releaseTimeEntriesForInvoice(invoiceId: string) {
  await prisma.timeEntry.updateMany({
    where: { invoiceId },
    data: {
      invoiceId: null,
      invoiceLineItemId: null,
      invoicedAt: null,
    },
  });
}

export function serializeTimeEntry(
  entry: Awaited<ReturnType<typeof getTimeEntriesForCompany>>[number],
) {
  return {
    id: entry.id,
    clientId: entry.clientId,
    clientName: entry.client?.name ?? null,
    projectId: entry.projectId,
    projectName: entry.project?.name ?? null,
    memberId: entry.memberId,
    memberName: entry.member?.name ?? entry.member?.email ?? null,
    description: entry.description,
    // Persist @db.Date as calendar YYYY-MM-DD to avoid local timezone off-by-one.
    date: entry.date.toISOString().slice(0, 10),
    durationMinutes: entry.durationMinutes,
    hours: Math.round((entry.durationMinutes / 60) * 100) / 100,
    hourlyRate: Number(entry.hourlyRate),
    billable: entry.billable,
    invoicedAt: entry.invoicedAt?.toISOString() ?? null,
    invoiceId: entry.invoiceId,
    invoiceNumber: entry.invoice?.number ?? null,
    createdAt: entry.createdAt.toISOString(),
  };
}

export async function getRecentTimeDescriptions(companyId: string, limit = 6) {
  const entries = await prisma.timeEntry.findMany({
    where: { companyId },
    select: { description: true },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: 40,
  });

  const seen = new Set<string>();
  const descriptions: string[] = [];

  for (const entry of entries) {
    const normalized = entry.description.trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    descriptions.push(normalized);
    if (descriptions.length >= limit) break;
  }

  return descriptions;
}
