import { format } from "date-fns";
import type { FollowUpSource, FollowUpStatus, Prisma } from "@easy-invoice/db";
import { prisma } from "@/lib/db";
import type { FollowUpInput, UpdateFollowUpInput } from "@/lib/schemas/follow-up";

const followUpInclude = {
  client: { select: { id: true, name: true } },
  invoice: { select: { id: true, number: true, status: true } },
  estimate: { select: { id: true, number: true, status: true } },
  member: { select: { id: true, name: true, email: true } },
} satisfies Prisma.FollowUpInclude;

export type FollowUpWithRelations = Prisma.FollowUpGetPayload<{
  include: typeof followUpInclude;
}>;

export type SerializedFollowUp = {
  id: string;
  title: string;
  notes: string | null;
  status: FollowUpStatus;
  dueDate: string | null;
  sortOrder: number;
  source: FollowUpSource;
  sourceKey: string | null;
  memberId: string | null;
  clientId: string | null;
  invoiceId: string | null;
  estimateId: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  client: { id: string; name: string } | null;
  invoice: { id: string; number: string; status: string } | null;
  estimate: { id: string; number: string; status: string } | null;
  member: { id: string; name: string | null; email: string } | null;
};

const MAX_DONE_FOLLOW_UPS = 100;
const SYNC_UPDATE_CHUNK_SIZE = 20;

/** Calendar date key for @db.Date values stored as UTC midnight. */
function dateKey(value: Date | null | undefined): string | null {
  if (!value) return null;
  return value.toISOString().slice(0, 10);
}

function toDateOnly(value: string | null | undefined): Date | null {
  if (!value) return null;
  const trimmed = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const date = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== trimmed) {
    return null;
  }
  return date;
}

function addDaysKey(key: string, days: number): string {
  const date = new Date(`${key}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function serializeFollowUp(item: FollowUpWithRelations): SerializedFollowUp {
  return {
    id: item.id,
    title: item.title,
    notes: item.notes,
    status: item.status,
    dueDate: dateKey(item.dueDate),
    sortOrder: item.sortOrder,
    source: item.source,
    sourceKey: item.sourceKey,
    memberId: item.memberId,
    clientId: item.clientId,
    invoiceId: item.invoiceId,
    estimateId: item.estimateId,
    completedAt: item.completedAt?.toISOString() ?? null,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    client: item.client,
    invoice: item.invoice,
    estimate: item.estimate,
    member: item.member,
  };
}

export async function getFollowUpsForCompany(companyId: string) {
  const [open, done] = await Promise.all([
    prisma.followUp.findMany({
      where: { companyId, status: "OPEN" },
      include: followUpInclude,
      orderBy: [{ sortOrder: "asc" }, { dueDate: "asc" }, { createdAt: "asc" }],
    }),
    prisma.followUp.findMany({
      where: { companyId, status: "DONE" },
      include: followUpInclude,
      orderBy: [{ completedAt: "desc" }, { updatedAt: "desc" }],
      take: MAX_DONE_FOLLOW_UPS,
    }),
  ]);
  return [...open, ...done];
}

async function assertLinkedEntities(
  companyId: string,
  data: { clientId?: string | null; invoiceId?: string | null; estimateId?: string | null },
) {
  if (data.invoiceId && data.estimateId) {
    throw new Error("Link either an invoice or an estimate, not both");
  }
  if (data.clientId) {
    const client = await prisma.client.findFirst({
      where: { id: data.clientId, companyId },
      select: { id: true },
    });
    if (!client) throw new Error("Client not found");
  }
  if (data.invoiceId) {
    const invoice = await prisma.invoice.findFirst({
      where: { id: data.invoiceId, companyId },
      select: { id: true, clientId: true },
    });
    if (!invoice) throw new Error("Invoice not found");
    if (invoice.clientId && data.clientId && data.clientId !== invoice.clientId) {
      throw new Error("Client does not match the selected invoice");
    }
    if (!data.clientId && invoice.clientId) {
      data.clientId = invoice.clientId;
    }
  }
  if (data.estimateId) {
    const estimate = await prisma.estimate.findFirst({
      where: { id: data.estimateId, companyId },
      select: { id: true, clientId: true },
    });
    if (!estimate) throw new Error("Estimate not found");
    if (estimate.clientId && data.clientId && data.clientId !== estimate.clientId) {
      throw new Error("Client does not match the selected estimate");
    }
    if (!data.clientId && estimate.clientId) {
      data.clientId = estimate.clientId;
    }
  }
}

async function nextOpenSortOrder(
  companyId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const maxOrder = await db.followUp.aggregate({
    where: { companyId, status: "OPEN" },
    _max: { sortOrder: true },
  });
  return (maxOrder._max.sortOrder ?? -1) + 1;
}

async function assertAssignee(companyId: string, memberId: string | null | undefined) {
  if (!memberId) return null;
  const member = await prisma.companyMember.findFirst({
    where: { id: memberId, companyId },
    select: { id: true },
  });
  if (!member) throw new Error("Assignee not found");
  return member.id;
}

/** Close open follow-ups linked to a resolved invoice or estimate. */
export async function resolveFollowUpsForInvoice(
  companyId: string,
  invoiceId: string,
  options?: { onlyAuto?: boolean },
) {
  return prisma.followUp.updateMany({
    where: {
      companyId,
      invoiceId,
      status: "OPEN",
      ...(options?.onlyAuto ? { source: { not: "MANUAL" } } : {}),
    },
    data: { status: "DONE", completedAt: new Date() },
  });
}

export async function resolveFollowUpsForEstimate(
  companyId: string,
  estimateId: string,
  options?: { onlyAuto?: boolean },
) {
  return prisma.followUp.updateMany({
    where: {
      companyId,
      estimateId,
      status: "OPEN",
      ...(options?.onlyAuto ? { source: { not: "MANUAL" } } : {}),
    },
    data: { status: "DONE", completedAt: new Date() },
  });
}

export async function getFollowUpActionCounts(companyId: string) {
  const todayKey = format(new Date(), "yyyy-MM-dd");
  const today = toDateOnly(todayKey)!;

  const [overdue, dueToday] = await Promise.all([
    prisma.followUp.count({
      where: {
        companyId,
        status: "OPEN",
        dueDate: { lt: today },
      },
    }),
    prisma.followUp.count({
      where: {
        companyId,
        status: "OPEN",
        dueDate: today,
      },
    }),
  ]);

  return { overdue, dueToday, actionable: overdue + dueToday };
}

/** Open follow-ups due today or earlier — for dashboard attention previews. */
export async function getActionableFollowUpPreviews(companyId: string, take = 5) {
  const todayKey = format(new Date(), "yyyy-MM-dd");
  const today = toDateOnly(todayKey)!;

  const rows = await prisma.followUp.findMany({
    where: {
      companyId,
      status: "OPEN",
      dueDate: { lte: today },
    },
    include: followUpInclude,
    orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
    take,
  });

  return rows.map((row) => {
    const due = dateKey(row.dueDate);
    const isOverdue = Boolean(due && due < todayKey);
    const href = row.invoiceId
      ? `/invoices/${row.invoiceId}`
      : row.estimateId
        ? `/estimates/${row.estimateId}`
        : "/follow-ups";
    const context =
      row.client?.name ??
      (row.invoice ? `Invoice ${row.invoice.number}` : null) ??
      (row.estimate ? `Estimate ${row.estimate.number}` : null) ??
      null;

    return {
      id: row.id,
      title: row.title,
      dueDate: due,
      isOverdue,
      href,
      context,
    };
  });
}

export async function createFollowUp(
  companyId: string,
  actorMemberId: string,
  input: FollowUpInput,
) {
  const payload = {
    clientId: input.clientId ?? null,
    invoiceId: input.invoiceId ?? null,
    estimateId: input.estimateId ?? null,
  };
  await assertLinkedEntities(companyId, payload);
  const assigneeId = await assertAssignee(
    companyId,
    input.memberId === undefined ? actorMemberId : input.memberId,
  );

  return prisma.followUp.create({
    data: {
      companyId,
      memberId: assigneeId,
      title: input.title.trim(),
      notes: input.notes?.trim() || null,
      dueDate: toDateOnly(input.dueDate),
      sortOrder: await nextOpenSortOrder(companyId),
      source: "MANUAL",
      clientId: payload.clientId,
      invoiceId: payload.invoiceId,
      estimateId: payload.estimateId,
    },
    include: followUpInclude,
  });
}

export async function updateFollowUp(
  companyId: string,
  id: string,
  input: UpdateFollowUpInput,
) {
  const existing = await prisma.followUp.findFirst({
    where: { id, companyId },
  });
  if (!existing) return null;

  const nextLinks = {
    clientId: input.clientId !== undefined ? input.clientId : existing.clientId,
    invoiceId: input.invoiceId !== undefined ? input.invoiceId : existing.invoiceId,
    estimateId: input.estimateId !== undefined ? input.estimateId : existing.estimateId,
  };

  const linksChanged =
    input.clientId !== undefined ||
    input.invoiceId !== undefined ||
    input.estimateId !== undefined;

  if (linksChanged) {
    if (!nextLinks.clientId && !nextLinks.invoiceId && !nextLinks.estimateId) {
      throw new Error("Link a client, invoice, or estimate");
    }
    await assertLinkedEntities(companyId, nextLinks);
  }

  let nextMemberId: string | null | undefined;
  if (input.memberId !== undefined) {
    nextMemberId = await assertAssignee(companyId, input.memberId);
  }

  const status = input.status;
  const markingDone = status === "DONE" && existing.status !== "DONE";
  const markingOpen = status === "OPEN" && existing.status !== "OPEN";

  return prisma.followUp.update({
    where: { id },
    data: {
      ...(input.title !== undefined && { title: input.title.trim() }),
      ...(input.notes !== undefined && { notes: input.notes?.trim() || null }),
      ...(input.dueDate !== undefined && { dueDate: toDateOnly(input.dueDate) }),
      ...(nextMemberId !== undefined && { memberId: nextMemberId }),
      ...(linksChanged && {
        clientId: nextLinks.clientId,
        invoiceId: nextLinks.invoiceId,
        estimateId: nextLinks.estimateId,
      }),
      ...(status !== undefined && {
        status,
        completedAt: markingDone ? new Date() : markingOpen ? null : existing.completedAt,
        ...(markingOpen ? { sortOrder: await nextOpenSortOrder(companyId) } : {}),
      }),
    },
    include: followUpInclude,
  });
}

export async function deleteFollowUp(companyId: string, id: string) {
  const result = await prisma.followUp.deleteMany({
    where: { id, companyId },
  });
  return result.count > 0;
}

export async function reorderFollowUps(companyId: string, orderedIds: string[]) {
  const uniqueOrderedIds = Array.from(new Set(orderedIds));
  if (uniqueOrderedIds.length === 0) {
    return getFollowUpsForCompany(companyId);
  }

  // One statement + per-company advisory lock avoids row-lock deadlocks
  // and keeps the allowed-ID check consistent with concurrent syncs/deletes.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${companyId}))`;

    const openItems = await tx.followUp.findMany({
      where: { companyId, status: "OPEN", id: { in: uniqueOrderedIds } },
      select: { id: true },
    });
    const allowed = new Set(openItems.map((item) => item.id));
    const ids = uniqueOrderedIds.filter((id) => allowed.has(id));
    if (ids.length === 0) return;

    const orders = ids.map((_, index) => index);
    await tx.$executeRaw`
      UPDATE "FollowUp" AS f
      SET "sortOrder" = data.new_order
      FROM (
        SELECT
          UNNEST(${ids}::text[]) AS id,
          UNNEST(${orders}::int[]) AS new_order
      ) AS data
      WHERE f.id = data.id
        AND f."companyId" = ${companyId}
        AND f.status = CAST('OPEN' AS "FollowUpStatus")
    `;
  });

  return getFollowUpsForCompany(companyId);
}

type Suggestion = {
  sourceKey: string;
  source: FollowUpSource;
  title: string;
  dueDate: Date | null;
  clientId: string | null;
  invoiceId: string | null;
  estimateId: string | null;
};

export async function syncFollowUpSuggestions(companyId: string, memberId: string) {
  const todayKey = format(new Date(), "yyyy-MM-dd");
  const dueSoonCutoff = addDaysKey(todayKey, 3);
  const estimateCutoff = addDaysKey(todayKey, 7);
  const dueSoonCutoffDate = toDateOnly(dueSoonCutoff)!;
  const estimateCutoffDate = toDateOnly(estimateCutoff)!;

  let created = 0;
  let updated = 0;
  let resolved = 0;
  let removed = 0;

  await prisma.$transaction(
    async (tx) => {
      // Serialize concurrent syncs per company before reading existing suggestions.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${companyId}))`;

      const [invoices, estimates, existing, initialNextOrder] = await Promise.all([
        tx.invoice.findMany({
          where: {
            companyId,
            status: { in: ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] },
            OR: [{ status: "OVERDUE" }, { dueDate: { lte: dueSoonCutoffDate } }],
          },
          select: {
            id: true,
            number: true,
            status: true,
            dueDate: true,
            clientId: true,
          },
        }),
        tx.estimate.findMany({
          where: {
            companyId,
            status: { in: ["SENT", "VIEWED", "EXPIRED"] },
            OR: [{ status: "EXPIRED" }, { validUntil: { lte: estimateCutoffDate } }],
          },
          select: {
            id: true,
            number: true,
            status: true,
            validUntil: true,
            clientId: true,
          },
        }),
        tx.followUp.findMany({
          where: { companyId, sourceKey: { not: null } },
          select: {
            id: true,
            sourceKey: true,
            status: true,
            title: true,
            dueDate: true,
            source: true,
            clientId: true,
            invoiceId: true,
            estimateId: true,
          },
        }),
        nextOpenSortOrder(companyId, tx),
      ]);

      const suggestions: Suggestion[] = [];

      for (const invoice of invoices) {
        const due = dateKey(invoice.dueDate);
        const isOverdue =
          invoice.status === "OVERDUE" || (due !== null && due < todayKey);

        if (isOverdue) {
          suggestions.push({
            sourceKey: `invoice:overdue:${invoice.id}`,
            source: "INVOICE_OVERDUE",
            title: `Follow up on overdue invoice ${invoice.number}`,
            dueDate: toDateOnly(due ?? todayKey),
            clientId: invoice.clientId,
            invoiceId: invoice.id,
            estimateId: null,
          });
          continue;
        }

        if (due && due >= todayKey && due <= dueSoonCutoff) {
          suggestions.push({
            sourceKey: `invoice:due-soon:${invoice.id}`,
            source: "INVOICE_DUE_SOON",
            title: `Invoice ${invoice.number} is due soon`,
            dueDate: toDateOnly(due),
            clientId: invoice.clientId,
            invoiceId: invoice.id,
            estimateId: null,
          });
        }
      }

      for (const estimate of estimates) {
        const validUntil = dateKey(estimate.validUntil);
        const isExpiring =
          estimate.status === "EXPIRED" ||
          (validUntil !== null && validUntil <= estimateCutoff);

        if (!isExpiring) continue;

        const expired =
          estimate.status === "EXPIRED" || (validUntil !== null && validUntil < todayKey);

        suggestions.push({
          sourceKey: `estimate:expiring:${estimate.id}`,
          source: "ESTIMATE_EXPIRING",
          title: expired
            ? `Follow up on expired estimate ${estimate.number}`
            : `Estimate ${estimate.number} expires soon`,
          dueDate: toDateOnly(validUntil ?? todayKey),
          clientId: estimate.clientId,
          invoiceId: null,
          estimateId: estimate.id,
        });
      }

      const byKey = new Map(
        existing
          .filter((item): item is typeof item & { sourceKey: string } => Boolean(item.sourceKey))
          .map((item) => [item.sourceKey, item]),
      );
      const activeKeys = new Set(suggestions.map((item) => item.sourceKey));

      let nextOrder = initialNextOrder;
      const toCreate: Prisma.FollowUpCreateManyInput[] = [];
      const toUpdate: Array<{ id: string; data: Prisma.FollowUpUncheckedUpdateInput }> = [];
      const toDeleteIds = new Set<string>();
      const toResolveIds: string[] = [];

      for (const suggestion of suggestions) {
        const isOverdueKey = suggestion.sourceKey.startsWith("invoice:overdue:");
        const invoiceId = isOverdueKey
          ? suggestion.sourceKey.slice("invoice:overdue:".length)
          : null;
        const dueSoonKey = invoiceId ? `invoice:due-soon:${invoiceId}` : null;
        const overdueRow = isOverdueKey ? byKey.get(suggestion.sourceKey) : undefined;
        const dueSoonRow = dueSoonKey ? byKey.get(dueSoonKey) : undefined;

        // Prefer a single row for an unpaid invoice: overdue wins, due-soon is promoted or removed.
        let current = byKey.get(suggestion.sourceKey);
        let deleteAfterPromote: typeof dueSoonRow | undefined;
        let promotedFromDueSoon = false;

        if (isOverdueKey) {
          if (overdueRow) {
            current = overdueRow;
            if (dueSoonRow) deleteAfterPromote = dueSoonRow;
          } else if (dueSoonRow) {
            promotedFromDueSoon = true;
            current = dueSoonRow;
            byKey.delete(dueSoonRow.sourceKey!);
            byKey.set(suggestion.sourceKey, {
              ...dueSoonRow,
              sourceKey: suggestion.sourceKey,
              source: suggestion.source,
              title: suggestion.title,
              dueDate: suggestion.dueDate,
              status: "OPEN",
            });
          }
        }

        if (deleteAfterPromote) {
          toDeleteIds.add(deleteAfterPromote.id);
          byKey.delete(deleteAfterPromote.sourceKey!);
        }

        if (!current) {
          toCreate.push({
            companyId,
            memberId,
            title: suggestion.title,
            dueDate: suggestion.dueDate,
            sortOrder: nextOrder++,
            source: suggestion.source,
            sourceKey: suggestion.sourceKey,
            clientId: suggestion.clientId,
            invoiceId: suggestion.invoiceId,
            estimateId: suggestion.estimateId,
          });
          continue;
        }

        // Reopen only when promoting a wrongly closed due-soon into overdue.
        // Do not reopen an overdue item the user marked Done on purpose.
        const shouldReopen = current.status === "DONE" && promotedFromDueSoon;
        if (current.status === "DONE" && !shouldReopen) {
          continue;
        }

        const unchanged =
          !shouldReopen &&
          current.sourceKey === suggestion.sourceKey &&
          current.title === suggestion.title &&
          dateKey(current.dueDate) === dateKey(suggestion.dueDate) &&
          current.source === suggestion.source &&
          current.clientId === suggestion.clientId &&
          current.invoiceId === suggestion.invoiceId &&
          current.estimateId === suggestion.estimateId;

        if (!unchanged) {
          toUpdate.push({
            id: current.id,
            data: {
              status: "OPEN",
              completedAt: null,
              ...(shouldReopen ? { sortOrder: nextOrder++ } : {}),
              title: suggestion.title,
              dueDate: suggestion.dueDate,
              source: suggestion.source,
              sourceKey: suggestion.sourceKey,
              clientId: suggestion.clientId,
              invoiceId: suggestion.invoiceId,
              estimateId: suggestion.estimateId,
            },
          });
        }
      }

      // Remove leftover due-soon rows once overdue is the active suggestion (fixes Done duplicates).
      for (const item of existing) {
        if (!item.sourceKey?.startsWith("invoice:due-soon:")) continue;
        const invoiceId = item.sourceKey.slice("invoice:due-soon:".length);
        if (!activeKeys.has(`invoice:overdue:${invoiceId}`)) continue;
        if (!byKey.has(item.sourceKey)) continue;

        toDeleteIds.add(item.id);
        byKey.delete(item.sourceKey);
      }

      for (const item of existing) {
        if (!item.sourceKey || item.status === "DONE") continue;
        if (activeKeys.has(item.sourceKey)) continue;
        if (!byKey.has(item.sourceKey)) continue;

        if (item.sourceKey.startsWith("invoice:due-soon:")) {
          const invoiceId = item.sourceKey.slice("invoice:due-soon:".length);
          if (activeKeys.has(`invoice:overdue:${invoiceId}`)) continue;
        }

        toResolveIds.push(item.id);
      }

      if (toDeleteIds.size > 0) {
        const res = await tx.followUp.deleteMany({
          where: { id: { in: Array.from(toDeleteIds) }, companyId },
        });
        removed = res.count;
      }

      if (toResolveIds.length > 0) {
        const res = await tx.followUp.updateMany({
          where: { id: { in: toResolveIds }, companyId, status: "OPEN" },
          data: { status: "DONE", completedAt: new Date() },
        });
        resolved = res.count;
      }

      for (let i = 0; i < toUpdate.length; i += SYNC_UPDATE_CHUNK_SIZE) {
        const chunk = toUpdate.slice(i, i + SYNC_UPDATE_CHUNK_SIZE);
        await Promise.all(
          chunk.map((entry) =>
            tx.followUp.update({
              where: { id: entry.id },
              data: entry.data,
            }),
          ),
        );
      }
      updated = toUpdate.length;

      if (toCreate.length > 0) {
        const res = await tx.followUp.createMany({
          data: toCreate,
          skipDuplicates: true,
        });
        created = res.count;
      }
    },
    { timeout: 15000 },
  );

  const items = await getFollowUpsForCompany(companyId);
  return { created, updated, resolved, removed, items };
}
