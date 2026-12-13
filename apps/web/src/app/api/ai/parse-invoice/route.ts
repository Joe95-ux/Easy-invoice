import { NextResponse } from "next/server";
import { requireApiWriter, parseJsonBody } from "@/lib/api/validation";
import { parseInvoiceFromText } from "@/lib/ai-docs";
import { parseInvoiceRequestSchema } from "@/lib/schemas/invoice";

/** Must be a literal for Next.js route config. */
export const maxDuration = 180;

export async function POST(request: Request) {
  const { member, response } = await requireApiWriter();
  if (response) return response;

  const body = await parseJsonBody<unknown>(request);
  if (body instanceof NextResponse) return body;

  const parsed = parseInvoiceRequestSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0]?.message;
    return NextResponse.json(
      { error: first || "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const draft = await parseInvoiceFromText(parsed.data.text, {
      localeHint: parsed.data.localeHint ?? member.company.locale,
      companyName: member.company.name,
      companyCurrency: member.company.currency,
      outputLanguage: "en",
      referenceDate:
        parsed.data.referenceDate ?? new Date().toISOString().slice(0, 10),
      documentKind: parsed.data.documentKind ?? "invoice",
      extractionMode: parsed.data.extractionMode ?? "full",
      knownClientName: parsed.data.knownClientName,
    });
    return NextResponse.json(draft);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Parse failed";
    const status = message.toLowerCase().includes("timed out") ? 504 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
