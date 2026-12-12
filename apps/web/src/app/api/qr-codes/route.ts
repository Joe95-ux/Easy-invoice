import { NextResponse } from "next/server";
import {
  parseJsonBody,
  requireApiMember,
  requireApiWriter,
} from "@/lib/api/validation";
import {
  accessPasswordMissing,
  qrCodeSchema,
} from "@/lib/schemas/qr-code";
import { isQrAccessPasswordStrong } from "@/lib/qr-codes/password";
import { createQrCode, getQrCodesForCompany } from "@/lib/qr-codes/service";
import { isPlanLimitError, planLimitResponse } from "@/lib/billing/entitlements";

export async function GET() {
  const { member, response } = await requireApiMember();
  if (response) return response;

  const qrCodes = await getQrCodesForCompany(member.companyId);
  return NextResponse.json({ qrCodes });
}

export async function POST(request: Request) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = qrCodeSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0]?.message;
    return NextResponse.json(
      { error: first || "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  if (parsed.data.passwordEnabled) {
    const password = parsed.data.password?.trim() ?? "";
    if (accessPasswordMissing(parsed.data) || !isQrAccessPasswordStrong(password)) {
      return NextResponse.json(
        { error: "Set a password of at least 8 characters to protect this QR code." },
        { status: 400 },
      );
    }
  }

  try {
    const qrCode = await createQrCode({
      companyId: member.companyId,
      memberId: member.id,
      name: parsed.data.name,
      type: parsed.data.type,
      content: parsed.data.content,
      design: parsed.data.design,
      passwordEnabled: parsed.data.passwordEnabled,
      password: parsed.data.password,
    });

    return NextResponse.json({ qrCode }, { status: 201 });
  } catch (error) {
    if (isPlanLimitError(error)) return planLimitResponse(error);
    throw error;
  }
}
