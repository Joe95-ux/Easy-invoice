import type { RetentionCampaignStatus } from "@easy-invoice/db";

export const RETENTION_FOLLOW_UP_DAYS = [7, 14, 30, 60] as const;

/** True when a one-off follow-up is still waiting to be issued. */
export function isRetentionFollowUpPending(campaign: {
  followUpAfterDays: number | null;
  followUpResolvedAt: string | null | Date;
  followUp: { id: string } | null | undefined;
  status: RetentionCampaignStatus;
}): boolean {
  return (
    campaign.status === "SENT" &&
    campaign.followUpAfterDays != null &&
    campaign.followUpResolvedAt == null &&
    !campaign.followUp
  );
}
