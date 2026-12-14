import { z } from "zod";
import { normalizeDraftDate } from "@/lib/draft-dates";
import { customFieldValuesSchema } from "@/lib/schemas/custom-fields";
import { appliedTaxesSchema } from "@/lib/schemas/tax-rates";

function parseDraftNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/,/g, "").replace(/[^0-9.\-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === "." || cleaned === "-.") return undefined;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : undefined;
}

const lineItemSchema = z.object({
  description: z.preprocess((value) => {
    if (typeof value === "string" && value.trim()) return value.trim();
    return "Item";
  }, z.string().min(1)),
  quantity: z.preprocess((value) => {
    const number = parseDraftNumber(value);
    return number != null && number > 0 ? number : 1;
  }, z.number().positive()),
  unit_price: z.preprocess((value) => {
    const number = parseDraftNumber(value);
    return number != null && number > 0 ? number : 0;
  }, z.number().nonnegative()),
  amount: z.preprocess((value) => {
    const number = parseDraftNumber(value);
    return number != null && number > 0 ? number : 0;
  }, z.number().nonnegative()),
});

const draftSectionSchema = z.object({
  title: z.preprocess((value) => {
    if (typeof value === "string") return value.trim().slice(0, 120);
    return "";
  }, z.string().max(120).default("")),
  items: z.array(lineItemSchema).min(1),
});

const draftDateSchema = z.preprocess(
  normalizeDraftDate,
  z.string().optional().nullable(),
);

/** AI often returns "" or a non-email string for missing contact fields. */
const optionalEmailSchema = z.preprocess((value) => {
  if (value == null) return null;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return z.string().email().safeParse(trimmed).success ? trimmed : null;
}, z.string().email().nullable().optional());

const optionalTextSchema = z.preprocess((value) => {
  if (value == null) return null;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}, z.string().nullable().optional());

const currencySchema = z.preprocess((value) => {
  if (typeof value === "string" && /^[A-Za-z]{3}$/.test(value.trim())) {
    return value.trim().toUpperCase();
  }
  return undefined;
}, z.string().length(3).default("USD"));

const taxRateSchema = z.preprocess((value) => {
  const number = parseDraftNumber(value);
  if (number == null || number < 0) return 0;
  if (number > 1) return Math.round((number / 100) * 10000) / 10000;
  return number;
}, z.number().min(0).max(1).default(0));

export const invoiceDraftSchema = z
  .object({
    client_name: z.preprocess((value) => {
      if (typeof value === "string" && value.trim()) return value.trim();
      return "Client";
    }, z.string().min(1)),
    client_email: optionalEmailSchema,
    client_phone: optionalTextSchema,
    client_address: optionalTextSchema,
    currency: currencySchema,
    issue_date: draftDateSchema,
    due_date: draftDateSchema,
    notes: optionalTextSchema,
    tax_rate: taxRateSchema,
    discount: z.preprocess((value) => {
      const number = parseDraftNumber(value);
      return number != null && number > 0 ? number : 0;
    }, z.number().min(0).default(0)),
    /** Prefer sections when the job is partitioned (upstairs / downstairs, etc.). */
    sections: z.preprocess((value) => {
      if (value == null) return undefined;
      if (!Array.isArray(value)) return value;
      return value.filter((section) => {
        if (!section || typeof section !== "object") return false;
        const items = (section as { items?: unknown }).items;
        return Array.isArray(items) && items.length > 0;
      });
    }, z.array(draftSectionSchema).optional()),
    line_items: z.preprocess(
      (value) => (value == null ? undefined : value),
      z.array(lineItemSchema).optional(),
    ),
    detected_language: optionalTextSchema,
    confidence: z.preprocess((value) => {
      if (value == null || value === "") return null;
      const number = parseDraftNumber(value);
      if (number == null) return null;
      if (number > 1 && number <= 100) return Math.round((number / 100) * 10000) / 10000;
      if (number < 0) return 0;
      if (number > 1) return 1;
      return number;
    }, z.number().min(0).max(1).optional().nullable()),
  })
  .transform((draft) => {
    const sections =
      draft.sections && draft.sections.length > 0
        ? draft.sections
        : draft.line_items && draft.line_items.length > 0
          ? [{ title: "", items: draft.line_items }]
          : [];
    const line_items = sections.flatMap((section) => section.items);
    return { ...draft, sections, line_items };
  })
  .pipe(
    z.object({
      client_name: z.string().min(1),
      client_email: z.string().email().nullable().optional(),
      client_phone: z.string().nullable().optional(),
      client_address: z.string().nullable().optional(),
      currency: z.string().length(3),
      issue_date: draftDateSchema,
      due_date: draftDateSchema,
      notes: z.string().nullable().optional(),
      tax_rate: z.number().min(0).max(1),
      discount: z.number().min(0),
      sections: z.array(draftSectionSchema).min(1),
      line_items: z.array(lineItemSchema).min(1),
      detected_language: z.string().nullable().optional(),
      confidence: z.number().min(0).max(1).optional().nullable(),
    }),
  );

export type InvoiceDraft = z.infer<typeof invoiceDraftSchema>;

const invoiceLineItemInputSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
  sortOrder: z.number().int().nonnegative(),
  sectionTitle: z.string().trim().max(120).nullable().optional(),
  sectionSortOrder: z.number().int().nonnegative().optional(),
  taxable: z.boolean().optional().default(true),
  timeEntryIds: z.array(z.string()).optional(),
  expenseIds: z.array(z.string()).optional(),
});

const invoiceInstallmentInputSchema = z.object({
  dueDate: z.string(),
  amount: z.number().positive(),
  label: z.string().optional(),
  sortOrder: z.number().int().nonnegative(),
});

export const createInvoiceSchema = z.object({
  clientId: z.string().optional(),
  projectId: z.string().min(1).optional().nullable(),
  templateId: z.string().optional(),
  clientName: z.string().min(1),
  clientEmail: z.string().email().optional().or(z.literal("")),
  clientPhone: z.string().optional(),
  clientAddress: z.string().optional(),
  notes: z.string().optional(),
  customFields: customFieldValuesSchema,
  currency: z.string().length(3),
  /** Legacy single rate; prefer `taxes` when present. */
  taxRate: z.number().min(0).max(1),
  taxes: appliedTaxesSchema.optional(),
  taxInclusive: z.boolean().optional(),
  taxCompound: z.boolean().optional(),
  exchangeRate: z.number().positive().nullable().optional(),
  exchangeRateDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  exchangeRateSource: z.enum(["ecb", "open-er", "manual"]).nullable().optional(),
  exchangeRateLocked: z.boolean().optional(),
  discount: z.number().min(0),
  issueDate: z.string().optional(),
  dueDate: z.string().optional(),
  lineItems: z.array(invoiceLineItemInputSchema).min(1, "At least one line item is required"),
  installments: z.array(invoiceInstallmentInputSchema).optional(),
});

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

export const updateInvoiceSchema = createInvoiceSchema.partial().extend({
  status: z
    .enum(["DRAFT", "SENT", "VIEWED", "PARTIALLY_PAID", "PAID", "OVERDUE", "CANCELLED", "CREDITED"])
    .optional(),
  templateId: z.string().optional().nullable(),
  clientEmail: z.string().email().optional(),
  dueDate: z.string().optional().nullable(),
  remindersPaused: z.boolean().optional(),
  installments: z.array(invoiceInstallmentInputSchema).optional(),
});

export const recordInvoicePaymentSchema = z.object({
  amount: z.number().positive(),
  paidAt: z.string().optional(),
  method: z.enum(["CASH", "CHECK", "BANK_TRANSFER", "CARD", "OTHER"]).optional(),
  reference: z.string().optional(),
  note: z.string().optional(),
});

export type RecordInvoicePaymentInput = z.infer<typeof recordInvoicePaymentSchema>;
export type InvoiceInstallmentInput = z.infer<typeof invoiceInstallmentInputSchema>;

export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;

export const parseInvoiceRequestSchema = z.object({
  text: z.string().trim().min(3, "Describe the job in a bit more detail."),
  localeHint: z.string().optional(),
  documentKind: z.enum(["invoice", "estimate"]).optional(),
  extractionMode: z.enum(["full", "lines_only"]).optional(),
  knownClientName: z.string().optional(),
  referenceDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

export const documentExtractionModeSchema = z.enum(["full", "lines_only"]);
export type DocumentExtractionMode = z.infer<typeof documentExtractionModeSchema>;

export const documentParseMetaSchema = z.object({
  extraction_mode: documentExtractionModeSchema,
  extraction_method: z.enum(["text", "vision", "plain_text"]),
  warnings: z.array(z.string()),
  source_filename: z.string(),
});

export type DocumentParseMeta = z.infer<typeof documentParseMetaSchema>;

export type AiApplyMeta = {
  sourceNotes?: string;
} & Partial<DocumentParseMeta>;

export const parseDocumentResponseSchema = documentParseMetaSchema.and(invoiceDraftSchema);

export type ParseDocumentResponse = z.infer<typeof parseDocumentResponseSchema>;

// Re-export company schemas for backwards compatibility
export {
  companyOnboardingSchema,
  companySettingsSchema,
  type CompanyOnboardingInput,
  type CompanySettingsInput,
} from "@/lib/schemas/company";
