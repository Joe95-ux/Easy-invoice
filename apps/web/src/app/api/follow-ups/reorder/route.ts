import { NextResponse } from "next/server";
import {
  parseJsonBody,
  requireApiWriter,
  validationError,
} from "@/lib/api/validation";
import {
  reorderFollowUps,
  serializeFollowUp,
} from "@/lib/follow-ups/service";
import { reorderFollowUpsSchema } from "@/lib/schemas/follow-up";

export async function POST(request: Request) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = reorderFollowUpsSchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  try {
    const items = await reorderFollowUps(member.companyId, parsed.data.orderedIds);
    return NextResponse.json({ followUps: items.map(serializeFollowUp) });
  } catch (error) {
    console.error("[POST /api/follow-ups/reorder]", error);
    const message = error instanceof Error ? error.message : "Failed to reorder follow-ups";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
