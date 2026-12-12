import type { Prisma } from "@easy-invoice/db";
import { prisma, type QrCodeStatus, type QrCodeType } from "@/lib/db";
import { generatePublicToken } from "@/lib/document-tokens";
import { normalizeQrDesign } from "@/lib/qr-codes/design";
import { hashQrPassword } from "@/lib/qr-codes/password";
import type { QrDesign, SerializedQrCode } from "@/lib/qr-codes/types";
import { assertCanCreateQrCode } from "@/lib/billing/entitlements";

const QR_INCLUDE = {
  member: { select: { name: true, email: true } },
  invoice: { select: { id: true, number: true } },
} satisfies Prisma.QrCodeInclude;

type QrCodeWithMember = Prisma.QrCodeGetPayload<{ include: typeof QR_INCLUDE }>;

export function serializeQrCode(qr: QrCodeWithMember): SerializedQrCode {
  return {
    id: qr.id,
    name: qr.name,
    type: qr.type,
    status: qr.status,
    token: qr.token,
    invoiceId: qr.invoiceId ?? null,
    invoice: qr.invoice ? { id: qr.invoice.id, number: qr.invoice.number } : null,
    passwordProtected: Boolean(qr.passwordHash),
    content: (qr.content ?? {}) as Record<string, unknown>,
    design: normalizeQrDesign(qr.design),
    scanCount: qr.scanCount,
    lastScannedAt: qr.lastScannedAt?.toISOString() ?? null,
    createdAt: qr.createdAt.toISOString(),
    updatedAt: qr.updatedAt.toISOString(),
    createdByName: qr.member?.name ?? qr.member?.email ?? null,
  };
}

export async function getQrCodesForCompany(companyId: string): Promise<SerializedQrCode[]> {
  const codes = await prisma.qrCode.findMany({
    where: { companyId },
    include: QR_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
  return codes.map(serializeQrCode);
}

export async function getQrCodeForCompany(
  id: string,
  companyId: string,
): Promise<SerializedQrCode | null> {
  const qr = await prisma.qrCode.findFirst({
    where: { id, companyId },
    include: QR_INCLUDE,
  });
  return qr ? serializeQrCode(qr) : null;
}

/** Public lookup used by the scan resolver. */
export async function getQrCodeByToken(token: string) {
  return prisma.qrCode.findUnique({
    where: { token },
    include: { company: { select: { name: true, logoUrl: true } } },
  });
}

export async function recordQrScan(id: string): Promise<void> {
  const now = new Date();
  await prisma.qrCode
    .update({
      where: { id },
      data: { scanCount: { increment: 1 }, lastScannedAt: now },
    })
    .catch(() => undefined);
  await prisma.qrScan.create({ data: { qrCodeId: id, scannedAt: now } }).catch(() => undefined);
}

function isUniqueTokenConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: string }).code === "P2002"
  );
}

type CreateQrCodeInput = {
  companyId: string;
  memberId?: string | null;
  name: string;
  type: QrCodeType;
  content: Record<string, unknown>;
  design: QrDesign;
  passwordEnabled?: boolean;
  password?: string;
  invoiceId?: string | null;
};

export async function createQrCode(input: CreateQrCodeInput): Promise<SerializedQrCode> {
  if (!input.invoiceId) {
    const company = await prisma.company.findUniqueOrThrow({
      where: { id: input.companyId },
      select: { plan: true },
    });
    await assertCanCreateQrCode(input.companyId, company.plan);
  }

  const password = input.password?.trim() ?? "";
  const passwordHash =
    input.passwordEnabled && password ? await hashQrPassword(password) : null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generatePublicToken();
    try {
      const qr = await prisma.qrCode.create({
        data: {
          companyId: input.companyId,
          memberId: input.memberId || null,
          name: input.name,
          type: input.type,
          token,
          passwordHash,
          content: input.content as Prisma.InputJsonValue,
          design: input.design as unknown as Prisma.InputJsonValue,
          ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
        },
        include: QR_INCLUDE,
      });
      return serializeQrCode(qr);
    } catch (error) {
      if (isUniqueTokenConflict(error) && attempt < 4) continue;
      throw error;
    }
  }

  throw new Error("Could not allocate a unique QR token");
}

type UpdateQrCodeInput = {
  name?: string;
  content?: Record<string, unknown>;
  design?: QrDesign;
  passwordEnabled?: boolean;
  password?: string;
};

/**
 * Resolve the password hash update:
 * - protection off → clear the hash
 * - protection on + new password typed → re-hash
 * - protection on + empty password → keep the existing hash (undefined = no change)
 */
async function resolvePasswordHashUpdate(
  input: UpdateQrCodeInput,
): Promise<string | null | undefined> {
  if (input.passwordEnabled === undefined) return undefined;
  if (!input.passwordEnabled) return null;
  const password = input.password?.trim() ?? "";
  if (password) return hashQrPassword(password);
  return undefined;
}

export async function updateQrCode(
  id: string,
  companyId: string,
  input: UpdateQrCodeInput,
): Promise<SerializedQrCode | null> {
  const existing = await prisma.qrCode.findFirst({
    where: { id, companyId },
    select: { id: true, passwordHash: true },
  });
  if (!existing) return null;

  if (input.passwordEnabled && !(input.password?.trim()) && !existing.passwordHash) {
    throw new Error("PASSWORD_REQUIRED");
  }

  const passwordHash = await resolvePasswordHashUpdate(input);

  const qr = await prisma.qrCode.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.content !== undefined && {
        content: input.content as Prisma.InputJsonValue,
      }),
      ...(input.design !== undefined && {
        design: input.design as unknown as Prisma.InputJsonValue,
      }),
      ...(passwordHash !== undefined && { passwordHash }),
    },
    include: QR_INCLUDE,
  });
  return serializeQrCode(qr);
}

export async function updateQrCodeStatus(
  id: string,
  companyId: string,
  status: QrCodeStatus,
): Promise<SerializedQrCode | null> {
  const existing = await prisma.qrCode.findFirst({
    where: { id, companyId },
    select: { id: true },
  });
  if (!existing) return null;

  const qr = await prisma.qrCode.update({
    where: { id },
    data: { status },
    include: QR_INCLUDE,
  });
  return serializeQrCode(qr);
}

export async function deleteQrCode(id: string, companyId: string): Promise<boolean> {
  const result = await prisma.qrCode.deleteMany({ where: { id, companyId } });
  return result.count > 0;
}
