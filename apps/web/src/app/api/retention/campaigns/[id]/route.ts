import { NextResponse } from "next/server";
import {
  parseJsonBody,
  requireApiMember,
  requireApiWriter,
  validationError,
} from "@/lib/api/validation";
import {
  cancelRetentionFollowUp,
  getRetentionCampaign,
  serializeRetentionCampaign,
} from "@/lib/retention/service";
import { z } from "zod";

type RouteContext = { params: Promise<{ id: string }> };

const patchSchema = z.object({
  cancelFollowUp: z.literal(true),
});

export async function GET(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiMember();
  if (response) return response;

  const { id } = await context.params;
  const campaign = await getRetentionCampaign(member.companyId, id);
  if (!campaign) {
    return NextResponse.json({ error: "Outreach not found" }, { status: 404 });
  }

  return NextResponse.json({ campaign: serializeRetentionCampaign(campaign) });
}

/** Cancel a scheduled retention follow-up that has not issued yet. */
export async function PATCH(request: Request, context: RouteContext) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const { id } = await context.params;
  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  try {
    const campaign = await cancelRetentionFollowUp(member.companyId, id);
    if (!campaign) {
      return NextResponse.json({ error: "Outreach not found" }, { status: 404 });
    }
    return NextResponse.json({ campaign: serializeRetentionCampaign(campaign) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not cancel follow-up";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
