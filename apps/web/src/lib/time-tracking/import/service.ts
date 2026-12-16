import { prisma } from "@/lib/db";
import type { TimeImportInput } from "@/lib/schemas/time-entry";
import { fetchClockifyTimeEntries } from "@/lib/time-tracking/import/clockify";
import type { NormalizedExternalTimeEntry } from "@/lib/time-tracking/import/types";
import { fetchTogglTimeEntries } from "@/lib/time-tracking/import/toggl";
import { resolveHourlyRateFromDefaults } from "@/lib/time-tracking/resolve-hourly-rate";

type ActiveClientRecord = {
  id: string;
  name: string;
  defaultHourlyRate: { toString(): string } | null;
};

function normalizeName(value: string) {
  return value.trim().toLowerCase();
}

function resolveClient(
  entry: NormalizedExternalTimeEntry,
  clients: ActiveClientRecord[],
  explicitClient: ActiveClientRecord | null,
  matchClientsByProject: boolean,
): ActiveClientRecord | null {
  if (explicitClient) return explicitClient;

  if (matchClientsByProject && entry.projectName) {
    const project = normalizeName(entry.projectName);
    const match = clients.find((client) => normalizeName(client.name) === project);
    if (match) return match;
  }

  return null;
}

export async function importExternalTimeEntries(
  companyId: string,
  memberId: string,
  input: TimeImportInput,
) {
  if (input.startDate > input.endDate) {
    throw new Error("Start date must be on or before end date");
  }

  const [clients, company] = await Promise.all([
    prisma.client.findMany({
      where: { companyId, archivedAt: null },
      select: { id: true, name: true, defaultHourlyRate: true },
    }),
    prisma.company.findUnique({
      where: { id: companyId },
      select: { defaultHourlyRate: true },
    }),
  ]);

  let explicitClient: ActiveClientRecord | null = null;
  if (input.clientId) {
    explicitClient = clients.find((client) => client.id === input.clientId) ?? null;
    if (!explicitClient) {
      throw new Error("Selected client was not found or is archived");
    }
  }

  const rows =
    input.provider === "toggl"
      ? await fetchTogglTimeEntries(input.apiKey, input.startDate, input.endDate)
      : await fetchClockifyTimeEntries(input.apiKey, input.startDate, input.endDate);

  const existing =
    rows.length > 0
      ? await prisma.timeEntry.findMany({
          where: {
            companyId,
            externalSource: input.provider,
            externalId: { in: rows.map((row) => row.externalId) },
          },
          select: { externalId: true },
        })
      : [];

  const existingIds = new Set(existing.map((row) => row.externalId));
  const companyDefaultRate = company?.defaultHourlyRate
    ? Number(company.defaultHourlyRate)
    : null;

  let imported = 0;
  let skipped = 0;
  let unmatched = 0;

  for (const row of rows) {
    if (existingIds.has(row.externalId)) {
      skipped += 1;
      continue;
    }

    const client = resolveClient(row, clients, explicitClient, input.matchClientsByProject);
    if (!client) {
      unmatched += 1;
      continue;
    }

    const hourlyRate =
      row.hourlyRate > 0
        ? row.hourlyRate
        : resolveHourlyRateFromDefaults({
            explicitRate: input.fallbackHourlyRate,
            clientDefaultHourlyRate: client.defaultHourlyRate
              ? Number(client.defaultHourlyRate)
              : null,
            companyDefaultHourlyRate: companyDefaultRate,
          });

    await prisma.timeEntry.create({
      data: {
        companyId,
        memberId,
        clientId: client.id,
        description: row.projectName
          ? `${row.projectName} — ${row.description}`
          : row.description,
        date: new Date(row.date),
        durationMinutes: Math.max(1, row.durationMinutes),
        hourlyRate,
        billable: row.billable,
        externalSource: input.provider,
        externalId: row.externalId,
      },
    });

    imported += 1;
  }

  return {
    imported,
    skipped,
    unmatched,
    total: rows.length,
  };
}
