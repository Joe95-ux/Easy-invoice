import {
  Prisma,
  type RetentionCampaignStatus,
  type RetentionSegment,
  type RetentionSendStatus,
} from "@easy-invoice/db";
import { prisma } from "@/lib/db";
import { getAppOrigin } from "@/lib/app-url";
import {
  assertProFeature,
  isProPlan,
  PlanLimitError,
} from "@/lib/billing/entitlements";
import { isEmailConfigured, sendRetentionEmail } from "@/lib/email";
import { listRetentionAudience } from "@/lib/retention/segments";
import { retentionUnsubscribeToken } from "@/lib/retention/unsubscribe";

export const RETENTION_MAX_RECIPIENTS = 200;

const SEND_STATUS_RANK: Record<RetentionSendStatus, number> = {
  FAILED: 0,
  SENDING: 1,
  QUEUED: 2,
  SKIPPED: 3,
  SENT: 4,
};

/** Emails per background batch. Kept small so one invocation stays inside a function timeout. */
export const RETENTION_SEND_BATCH = 8;

/** Reclaim rows stuck in SENDING after a crashed worker. Safely above Vercel's 60s maxDuration. */
const STALE_SEND_CLAIM_MS = 5 * 60 * 1000;

export { RETENTION_FOLLOW_UP_DAYS } from "@/lib/retention/follow-up";

const followUpSummarySelect = {
  id: true,
  status: true,
  sentAt: true,
  sentCount: true,
  failedCount: true,
  recipientCount: true,
} as const;

type RetentionFollowUpSummary = {
  id: string;
  status: RetentionCampaignStatus;
  sentAt: Date | null;
  sentCount: number;
  failedCount: number;
  recipientCount: number;
  /** Present on the detail read, so a failed follow-up can be inspected. */
  sends?: RetentionSendRecord[];
};

type RetentionSendRecord = {
  id: string;
  email: string;
  status: RetentionSendStatus;
  error: string | null;
  sentAt: Date;
  client: { id: string; name: string };
};

type RetentionCampaignRecord = {
  id: string;
  name: string | null;
  subject: string;
  message: string;
  segment: RetentionSegment;
  status: RetentionCampaignStatus;
  sentAt: Date | null;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  followUpAfterDays: number | null;
  followUpSubject: string | null;
  followUpMessage: string | null;
  followUpResolvedAt: Date | null;
  followUpCancelledAt: Date | null;
  createdAt: Date;
  member: { id: string; name: string | null; email: string } | null;
  followUp?: RetentionFollowUpSummary | null;
  /** Present only when recipient rows were loaded. */
  sends?: RetentionSendRecord[];
};

const campaignMemberSelect = {
  id: true,
  name: true,
  email: true,
} as const;

export function personalizeRetentionMessage(
  template: string,
  vars: { name: string; company: string },
): string {
  return template
    .replaceAll("{{name}}", vars.name)
    .replaceAll("{{company}}", vars.company);
}

function serializeRetentionSends(sends: RetentionSendRecord[]) {
  return [...sends]
    .sort((a, b) => {
      const rank = SEND_STATUS_RANK[a.status] - SEND_STATUS_RANK[b.status];
      if (rank !== 0) return rank;
      return b.sentAt.getTime() - a.sentAt.getTime();
    })
    .map((send) => ({
      id: send.id,
      email: send.email,
      status: send.status,
      error: send.error,
      sentAt: send.sentAt.toISOString(),
      client: { id: send.client.id, name: send.client.name },
    }));
}

export function serializeRetentionCampaign(campaign: RetentionCampaignRecord) {
  return {
    id: campaign.id,
    name: campaign.name,
    subject: campaign.subject,
    message: campaign.message,
    segment: campaign.segment,
    status: campaign.status,
    sentAt: campaign.sentAt?.toISOString() ?? null,
    recipientCount: campaign.recipientCount,
    sentCount: campaign.sentCount,
    failedCount: campaign.failedCount,
    followUpAfterDays: campaign.followUpAfterDays,
    followUpSubject: campaign.followUpSubject,
    followUpMessage: campaign.followUpMessage,
    followUpResolvedAt: campaign.followUpResolvedAt?.toISOString() ?? null,
    followUpCancelledAt: campaign.followUpCancelledAt?.toISOString() ?? null,
    followUp: campaign.followUp
      ? {
          id: campaign.followUp.id,
          status: campaign.followUp.status,
          sentAt: campaign.followUp.sentAt?.toISOString() ?? null,
          sentCount: campaign.followUp.sentCount,
          failedCount: campaign.followUp.failedCount,
          recipientCount: campaign.followUp.recipientCount,
          ...(campaign.followUp.sends
            ? { sends: serializeRetentionSends(campaign.followUp.sends) }
            : {}),
        }
      : null,
    createdAt: campaign.createdAt.toISOString(),
    member: campaign.member
      ? { id: campaign.member.id, name: campaign.member.name, email: campaign.member.email }
      : null,
    recipientsLoaded: campaign.sends != null,
    sends: serializeRetentionSends(campaign.sends ?? []),
  };
}

export type SerializedRetentionCampaign = ReturnType<typeof serializeRetentionCampaign>;

export async function getRetentionCampaigns(companyId: string) {
  return prisma.retentionCampaign.findMany({
    where: { companyId, followUpOfId: null },
    include: {
      member: { select: campaignMemberSelect },
      followUp: { select: followUpSummarySelect },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
}

export async function getRetentionCampaign(companyId: string, campaignId: string) {
  return prisma.retentionCampaign.findFirst({
    where: { id: campaignId, companyId },
    include: {
      member: { select: campaignMemberSelect },
      followUp: {
        select: {
          ...followUpSummarySelect,
          sends: {
            include: { client: { select: { id: true, name: true } } },
          },
        },
      },
      sends: {
        include: { client: { select: { id: true, name: true } } },
      },
    },
  });
}

export async function sendRetentionCampaign(input: {
  companyId: string;
  memberId: string;
  plan: string | null | undefined;
  segment: RetentionSegment;
  subject: string;
  message: string;
  name?: string;
  followUpAfterDays?: number;
  followUpSubject?: string;
  followUpMessage?: string;
}) {
  assertProFeature(input.plan, "email_invoices");

  if (!isEmailConfigured()) {
    throw new Error("Email is not configured. Set RESEND_API_KEY to send outreach.");
  }

  const company = await prisma.company.findUnique({
    where: { id: input.companyId },
    select: { id: true },
  });
  if (!company) throw new Error("Company not found");

  const audience = await listRetentionAudience(input.companyId, input.segment);
  if (audience.length === 0) {
    throw new Error("No reachable clients in this segment");
  }
  if (audience.length > RETENTION_MAX_RECIPIENTS) {
    throw new PlanLimitError(
      `This segment has ${audience.length} people. Each send is limited to ${RETENTION_MAX_RECIPIENTS}. Choose a smaller segment and try again.`,
    );
  }

  const campaign = await prisma.retentionCampaign.create({
    data: {
      companyId: input.companyId,
      memberId: input.memberId,
      name: input.name?.trim() || null,
      subject: input.subject.trim(),
      message: input.message.trim(),
      segment: input.segment,
      status: "SENDING",
      recipientCount: audience.length,
      followUpAfterDays: input.followUpAfterDays ?? null,
      followUpSubject: input.followUpSubject?.trim() || null,
      followUpMessage: input.followUpMessage?.trim() || null,
      sends: {
        create: audience.map((client) => ({
          clientId: client.id,
          email: client.email,
          status: "QUEUED" as const,
        })),
      },
    },
    include: {
      member: { select: campaignMemberSelect },
      followUp: { select: followUpSummarySelect },
      sends: {
        include: { client: { select: { id: true, name: true } } },
      },
    },
  });

  return campaign;
}

const FOLLOW_UP_ISSUE_LIMIT = 10;

function invoiceActivitySince(since: Date) {
  return {
    OR: [
      { createdAt: { gte: since } },
      { issueDate: { gte: since } },
      { sentAt: { gte: since } },
      { paidAt: { gte: since } },
    ],
  };
}

/**
 * Create the one follow-up for sends whose wait has elapsed.
 * Only due rows are selected, so a 60-day wait cannot block a 7-day one.
 * Free plans stay unresolved and are retried after an upgrade.
 */
export async function issueDueRetentionFollowUps(companyId?: string): Promise<string[]> {
  if (!isEmailConfigured()) return [];

  const companyFilter = companyId
    ? Prisma.sql`AND c."companyId" = ${companyId}`
    : Prisma.empty;
  const due = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT c.id
    FROM "RetentionCampaign" c
    INNER JOIN "Company" co ON co.id = c."companyId"
    WHERE c."followUpOfId" IS NULL
      AND c."followUpResolvedAt" IS NULL
      AND c."followUpAfterDays" IS NOT NULL
      AND c."followUpSubject" IS NOT NULL
      AND c."followUpMessage" IS NOT NULL
      AND c.status::text = 'SENT'
      AND c."sentAt" IS NOT NULL
      AND c."sentAt" + (c."followUpAfterDays" * INTERVAL '1 day') <= NOW()
      AND co.plan::text <> 'FREE'
      ${companyFilter}
    ORDER BY c."sentAt" ASC
    LIMIT ${Prisma.raw(String(FOLLOW_UP_ISSUE_LIMIT))}
  `;

  const created: string[] = [];
  for (const row of due) {
    const followUpId = await issueRetentionFollowUp(row.id);
    if (followUpId) created.push(followUpId);
  }
  return created;
}

async function issueRetentionFollowUp(parentId: string): Promise<string | null> {
  const parent = await prisma.retentionCampaign.findUnique({
    where: { id: parentId },
    include: { company: { select: { plan: true } } },
  });
  if (
    !parent ||
    parent.followUpOfId ||
    parent.followUpResolvedAt ||
    parent.status !== "SENT" ||
    !parent.sentAt ||
    parent.followUpAfterDays == null ||
    !parent.followUpSubject ||
    !parent.followUpMessage
  ) {
    return null;
  }
  if (!isProPlan(parent.company.plan) || !isEmailConfigured()) return null;

  const since = parent.sentAt;
  const sentRows = await prisma.retentionCampaignSend.findMany({
    where: { campaignId: parent.id, status: "SENT" },
    select: { clientId: true },
  });
  if (sentRows.length === 0) {
    await prisma.retentionCampaign.updateMany({
      where: { id: parent.id, followUpResolvedAt: null },
      data: { followUpResolvedAt: new Date() },
    });
    return null;
  }

  const sentClientIds = [...new Set(sentRows.map((row) => row.clientId))];
  const clients = await prisma.client.findMany({
    where: {
      id: { in: sentClientIds },
      companyId: parent.companyId,
      archivedAt: null,
      marketingOptIn: true,
      invoices: { none: invoiceActivitySince(since) },
    },
    select: { id: true, email: true },
  });

  const audience = clients.flatMap((client) => {
    const email = client.email?.trim();
    if (!email) return [];
    return [{ id: client.id, email }];
  });

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.retentionCampaign.updateMany({
      where: { id: parent.id, followUpResolvedAt: null },
      data: { followUpResolvedAt: new Date() },
    });
    if (claimed.count !== 1) return null;
    if (audience.length === 0) return null;

    const followUp = await tx.retentionCampaign.create({
      data: {
        companyId: parent.companyId,
        memberId: parent.memberId,
        subject: parent.followUpSubject!,
        message: parent.followUpMessage!,
        segment: parent.segment,
        status: "SENDING",
        recipientCount: audience.length,
        followUpOfId: parent.id,
        sends: {
          create: audience.map((client) => ({
            clientId: client.id,
            email: client.email,
            status: "QUEUED" as const,
          })),
        },
      },
      select: { id: true },
    });
    return followUp.id;
  }, { maxWait: 10_000, timeout: 20_000 });
}

export type RetentionBatchResult = {
  done: boolean;
  busy: boolean;
  processed: number;
};

async function finishRetentionCampaign(
  db: Pick<typeof prisma, "retentionCampaignSend" | "retentionCampaign">,
  campaignId: string,
) {
  const [sentCount, failedCount, campaign] = await Promise.all([
    db.retentionCampaignSend.count({ where: { campaignId, status: "SENT" } }),
    db.retentionCampaignSend.count({ where: { campaignId, status: "FAILED" } }),
    db.retentionCampaign.findUnique({
      where: { id: campaignId },
      select: {
        followUpOfId: true,
        followUpAfterDays: true,
        followUpResolvedAt: true,
      },
    }),
  ]);
  // All-SKIPPED (e.g. everyone already invoiced) is success, not failure.
  const status: RetentionCampaignStatus =
    sentCount > 0 || failedCount === 0 ? "SENT" : "FAILED";
  const closeScheduledFollowUp =
    sentCount === 0 &&
    campaign != null &&
    campaign.followUpOfId == null &&
    campaign.followUpAfterDays != null &&
    campaign.followUpResolvedAt == null;

  await db.retentionCampaign.updateMany({
    where: { id: campaignId, status: "SENDING" },
    data: {
      status,
      sentAt: new Date(),
      sentCount,
      failedCount,
      ...(closeScheduledFollowUp ? { followUpResolvedAt: new Date() } : {}),
    },
  });
}

/**
 * Claim the next batch of queued recipients in a short transaction, then send
 * and commit each row outside any transaction so a timeout or crash never rolls
 * back already-delivered emails.
 */
export async function processRetentionBatch(
  campaignId: string,
  originInput?: string,
): Promise<RetentionBatchResult> {
  const configured = originInput ?? process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL;
  let origin = configured?.replace(/\/$/, "") ?? "";
  if (!origin) {
    try {
      origin = await getAppOrigin();
    } catch {
      throw new Error("APP_URL is required to send retention email");
    }
  }

  const claim = await prisma.$transaction(async (tx) => {
    const campaign = await tx.retentionCampaign.findUnique({
      where: { id: campaignId },
      include: {
        company: { select: { id: true, name: true, email: true } },
        followUpOf: { select: { sentAt: true } },
      },
    });
    if (!campaign || campaign.status !== "SENDING") {
      return { state: "done" as const };
    }

    // Re-queue rows left in SENDING by a crashed worker (Resend Idempotency-Key prevents dupes).
    const staleBefore = new Date(Date.now() - STALE_SEND_CLAIM_MS);
    await tx.retentionCampaignSend.updateMany({
      where: {
        campaignId,
        status: "SENDING",
        OR: [{ claimedAt: null }, { claimedAt: { lt: staleBefore } }],
      },
      data: { status: "QUEUED", claimedAt: null },
    });

    const claimedIds = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE "RetentionCampaignSend"
      SET status = 'SENDING'::"RetentionSendStatus", "claimedAt" = NOW()
      WHERE id IN (
        SELECT id
        FROM "RetentionCampaignSend"
        WHERE "campaignId" = ${campaignId}
          AND status = 'QUEUED'::"RetentionSendStatus"
        ORDER BY id ASC
        LIMIT ${Prisma.raw(String(RETENTION_SEND_BATCH))}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `;

    if (claimedIds.length === 0) {
      const activeSending = await tx.retentionCampaignSend.count({
        where: { campaignId, status: "SENDING" },
      });
      if (activeSending > 0) {
        return { state: "busy" as const };
      }
      await finishRetentionCampaign(tx, campaignId);
      return { state: "done" as const };
    }

    const rows = await tx.retentionCampaignSend.findMany({
      where: { id: { in: claimedIds.map((r) => r.id) } },
      orderBy: { id: "asc" },
      include: {
        client: { select: { id: true, name: true, marketingOptIn: true, archivedAt: true } },
      },
    });

    return { state: "claimed" as const, campaign, rows };
  });

  if (claim.state === "done") return { done: true, busy: false, processed: 0 };
  if (claim.state === "busy") return { done: false, busy: true, processed: 0 };

  const { campaign, rows } = claim;

  for (const row of rows) {
    if (!row.client.marketingOptIn) {
      await prisma.retentionCampaignSend.update({
        where: { id: row.id },
        data: { status: "SKIPPED", error: null, claimedAt: null },
      });
      continue;
    }

    if (campaign.followUpOf) {
      let skipReason: string | null = null;
      if (row.client.archivedAt) {
        skipReason = "Client is archived";
      } else if (campaign.followUpOf.sentAt) {
        const activity = await prisma.invoice.count({
          where: {
            companyId: campaign.companyId,
            clientId: row.clientId,
            ...invoiceActivitySince(campaign.followUpOf.sentAt),
          },
        });
        if (activity > 0) skipReason = "Has a newer invoice";
      }
      if (skipReason) {
        await prisma.retentionCampaignSend.update({
          where: { id: row.id },
          data: { status: "SKIPPED", error: skipReason, claimedAt: null },
        });
        continue;
      }
    }

    const token = retentionUnsubscribeToken(row.clientId, campaign.companyId);
    const unsubscribeUrl = `${origin}/unsubscribe/${token}`;
    const listUnsubscribeUrl = `${origin}/api/public/unsubscribe?token=${encodeURIComponent(token)}`;
    try {
      await sendRetentionEmail({
        to: row.email,
        companyName: campaign.company.name,
        subject: personalizeRetentionMessage(campaign.subject, {
          name: row.client.name,
          company: campaign.company.name,
        }),
        message: personalizeRetentionMessage(campaign.message, {
          name: row.client.name,
          company: campaign.company.name,
        }),
        unsubscribeUrl,
        listUnsubscribeUrl,
        replyTo: campaign.company.email,
        idempotencyKey: `retention-send-${row.id}`,
      });
      await prisma.retentionCampaignSend.update({
        where: { id: row.id },
        data: { status: "SENT", sentAt: new Date(), error: null, claimedAt: null },
      });
    } catch (error) {
      await prisma.retentionCampaignSend.update({
        where: { id: row.id },
        data: {
          status: "FAILED",
          sentAt: new Date(),
          error: error instanceof Error ? error.message : "Send failed",
          claimedAt: null,
        },
      });
    }
  }

  const [remaining, sentCount, failedCount] = await Promise.all([
    prisma.retentionCampaignSend.count({
      where: { campaignId, status: { in: ["QUEUED", "SENDING"] } },
    }),
    prisma.retentionCampaignSend.count({ where: { campaignId, status: "SENT" } }),
    prisma.retentionCampaignSend.count({ where: { campaignId, status: "FAILED" } }),
  ]);

  if (remaining === 0) {
    await finishRetentionCampaign(prisma, campaignId);
    return { done: true, busy: false, processed: rows.length };
  }

  await prisma.retentionCampaign.updateMany({
    where: { id: campaignId, status: "SENDING" },
    data: { sentCount, failedCount },
  });
  return { done: false, busy: false, processed: rows.length };
}

export async function listSendingRetentionCampaignIds(): Promise<string[]> {
  const rows = await prisma.retentionCampaign.findMany({
    where: { status: "SENDING" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  return rows.map((row) => row.id);
}

/**
 * Cancel a scheduled follow-up before cron issues it.
 * Returns null if the campaign is missing; throws if it cannot be cancelled.
 */
export async function cancelRetentionFollowUp(companyId: string, campaignId: string) {
  const campaign = await prisma.retentionCampaign.findFirst({
    where: { id: campaignId, companyId, followUpOfId: null },
    include: {
      member: { select: campaignMemberSelect },
      followUp: { select: followUpSummarySelect },
    },
  });
  if (!campaign) return null;

  if (
    campaign.status !== "SENT" ||
    campaign.followUpAfterDays == null ||
    campaign.followUpResolvedAt ||
    campaign.followUp
  ) {
    throw new Error(
      campaign.followUp
        ? "This follow-up already sent and cannot be cancelled"
        : campaign.followUpResolvedAt
          ? "This follow-up is already closed"
          : "No scheduled follow-up to cancel",
    );
  }

  const now = new Date();
  const updated = await prisma.retentionCampaign.updateMany({
    where: {
      id: campaignId,
      companyId,
      followUpResolvedAt: null,
      followUp: { is: null },
    },
    data: {
      followUpResolvedAt: now,
      followUpCancelledAt: now,
    },
  });
  if (updated.count !== 1) {
    throw new Error("This follow-up already sent or was cancelled");
  }

  return getRetentionCampaign(companyId, campaignId);
}

export async function optOutClientMarketing(clientId: string, companyId: string) {
  const client = await prisma.client.findFirst({
    where: { id: clientId, companyId },
    select: { id: true, name: true, marketingOptIn: true },
  });
  if (!client) return null;

  if (!client.marketingOptIn) {
    return { client, alreadyOptedOut: true as const };
  }

  const updated = await prisma.client.update({
    where: { id: clientId },
    data: {
      marketingOptIn: false,
      marketingOptOutAt: new Date(),
      marketingOptInAt: null,
    },
    select: { id: true, name: true, marketingOptIn: true },
  });

  return { client: updated, alreadyOptedOut: false as const };
}
