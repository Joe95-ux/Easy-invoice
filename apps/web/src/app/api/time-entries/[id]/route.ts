import { NextResponse } from "next/server";
import {
  parseJsonBody,
  requireApiWriter,
  validationError,
} from "@/lib/api/validation";
import { prisma } from "@/lib/db";
import { updateTimeEntrySchema } from "@/lib/schemas/time-entry";
import { serializeTimeEntry, updateTimeEntry } from "@/lib/time-tracking/service";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: RouteContext) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const { id } = await context.params;
  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = updateTimeEntrySchema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  try {
    const entry = await updateTimeEntry(member.companyId, id, parsed.data);
    return NextResponse.json({ entry: serializeTimeEntry(entry) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update time entry";
    if (message === "Not found") {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    if (message.includes("cannot be edited")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(_request: Request, context: RouteContext) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const { id } = await context.params;
  const existing = await prisma.timeEntry.findFirst({
    where: { id, companyId: member.companyId },
    select: { id: true, invoicedAt: true },
  });

  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (existing.invoicedAt) {
    return NextResponse.json({ error: "Billed time entries cannot be deleted" }, { status: 409 });
  }

  await prisma.timeEntry.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
