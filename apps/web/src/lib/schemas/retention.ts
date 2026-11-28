import { z } from "zod";

export const retentionSegmentSchema = z.enum([
  "PAID_CLIENTS",
  "INACTIVE_60",
  "OPEN_ESTIMATES",
  "ALL_REACHABLE",
]);

export const retentionFollowUpDaysSchema = z.union([
  z.literal(7),
  z.literal(14),
  z.literal(30),
  z.literal(60),
]);

export const createRetentionCampaignSchema = z
  .object({
    segment: retentionSegmentSchema,
    subject: z.string().trim().min(1, "Subject is required").max(200),
    message: z.string().trim().min(1, "Message is required").max(4000),
    name: z.string().trim().max(120).optional(),
    followUpAfterDays: retentionFollowUpDaysSchema.optional(),
    followUpSubject: z.string().trim().max(200).optional(),
    followUpMessage: z.string().trim().max(4000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.followUpAfterDays == null) return;
    if (!value.followUpSubject) {
      ctx.addIssue({
        code: "custom",
        path: ["followUpSubject"],
        message: "Follow-up subject is required",
      });
    }
    if (!value.followUpMessage) {
      ctx.addIssue({
        code: "custom",
        path: ["followUpMessage"],
        message: "Follow-up message is required",
      });
    }
  });

export type CreateRetentionCampaignInput = z.infer<typeof createRetentionCampaignSchema>;
