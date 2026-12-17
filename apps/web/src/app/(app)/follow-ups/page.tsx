import { PageScroll } from "@/components/app-shell/app-shell";
import { FollowUpsPageContent } from "@/features/follow-ups/components/follow-ups-page-content";
import { requireMember } from "@/lib/auth";
import { ensureClientsInList, getClientsForMember } from "@/lib/clients";
import { prisma } from "@/lib/db";
import {
  getFollowUpsForCompany,
  serializeFollowUp,
  syncFollowUpSuggestions,
} from "@/lib/follow-ups/service";
import { canWriteDocuments } from "@/lib/team";

export default async function FollowUpsPage() {
  const member = await requireMember();
  const canWrite = canWriteDocuments(member.role);

  // Run sync (reusing its returned rows) in parallel with picker queries to avoid a waterfall.
  const followUpsPromise = canWrite
    ? syncFollowUpSuggestions(member.companyId, member.id)
        .then((result) => result.items)
        .catch(() => getFollowUpsForCompany(member.companyId))
    : getFollowUpsForCompany(member.companyId);

  const [followUps, clients, invoices, estimates, members] = await Promise.all([
    followUpsPromise,
    getClientsForMember(member.companyId, "active"),
    prisma.invoice.findMany({
      where: { companyId: member.companyId },
      select: { id: true, number: true, clientId: true, client: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    prisma.estimate.findMany({
      where: { companyId: member.companyId },
      select: { id: true, number: true, clientId: true, client: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    prisma.companyMember.findMany({
      where: { companyId: member.companyId },
      select: { id: true, name: true, email: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const invoiceIdsInList = new Set(invoices.map((item) => item.id));
  const missingInvoiceIds = Array.from(
    new Set(
      followUps
        .map((item) => item.invoiceId)
        .filter((id): id is string => Boolean(id) && !invoiceIdsInList.has(id!)),
    ),
  );
  const estimateIdsInList = new Set(estimates.map((item) => item.id));
  const missingEstimateIds = Array.from(
    new Set(
      followUps
        .map((item) => item.estimateId)
        .filter((id): id is string => Boolean(id) && !estimateIdsInList.has(id!)),
    ),
  );

  const [pickerClients, extraInvoices, extraEstimates] = await Promise.all([
    ensureClientsInList(
      member.companyId,
      clients,
      followUps.map((item) => item.clientId),
    ),
    missingInvoiceIds.length > 0
      ? prisma.invoice.findMany({
          where: { companyId: member.companyId, id: { in: missingInvoiceIds } },
          select: { id: true, number: true, clientId: true, client: { select: { name: true } } },
        })
      : Promise.resolve([]),
    missingEstimateIds.length > 0
      ? prisma.estimate.findMany({
          where: { companyId: member.companyId, id: { in: missingEstimateIds } },
          select: { id: true, number: true, clientId: true, client: { select: { name: true } } },
        })
      : Promise.resolve([]),
  ]);

  const pickerInvoices = [...invoices, ...extraInvoices];
  const pickerEstimates = [...estimates, ...extraEstimates];

  return (
    <PageScroll>
      <FollowUpsPageContent
        initialFollowUps={followUps.map(serializeFollowUp)}
        currentMemberId={member.id}
        canWrite={canWrite}
        clients={pickerClients.map((client) => ({ id: client.id, label: client.name }))}
        invoices={pickerInvoices.map((invoice) => ({
          id: invoice.id,
          label: invoice.client?.name
            ? `${invoice.number} · ${invoice.client.name}`
            : invoice.number,
          clientId: invoice.clientId,
        }))}
        estimates={pickerEstimates.map((estimate) => ({
          id: estimate.id,
          label: estimate.client?.name
            ? `${estimate.number} · ${estimate.client.name}`
            : estimate.number,
          clientId: estimate.clientId,
        }))}
        members={members.map((row) => ({
          id: row.id,
          label: row.name?.trim() || row.email,
        }))}
      />
    </PageScroll>
  );
}
