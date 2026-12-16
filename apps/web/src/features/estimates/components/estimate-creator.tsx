"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { EyeIcon, ClockIcon, PackageIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/app-shell/page-header";
import {
  DocumentPreviewDrawer,
  type PreviewCompany,
} from "@/components/document-preview-drawer";
import { DiscountField } from "@/components/forms/discount-field";
import { DatePicker } from "@/components/forms/date-picker";
import { FormCard } from "@/components/forms/form-card";
import { FormField } from "@/components/forms/form-field";
import { FormSection } from "@/components/forms/form-section";
import { FormStepProgress, type FormStep } from "@/components/forms/form-step-progress";
import { PhoneInput } from "@/components/forms/phone-input";
import { SearchableSelect } from "@/components/forms/searchable-select";
import { Field, FieldContent, FieldLabel } from "@/components/ui/field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { AiDocumentParseTab } from "@/features/invoices/components/ai-document-parse-tab";
import { AddFromLibraryDialog } from "@/features/products/components/add-from-library-dialog";
import { AddUnbilledTimeDialog } from "@/features/time/components/add-unbilled-time-dialog";
import { UnsavedChangesDialog } from "@/components/unsaved-changes-dialog";
import {
  InvoiceLineItems,
  appendItemsToLastSection,
  createDefaultSections,
  lineItemHasContent,
  type LineItemInput,
  type LineItemSectionInput,
} from "@/features/invoices/components/invoice-line-items";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { InvoiceTotalsSummary } from "@/features/invoices/components/invoice-totals-summary";
import { TemplateCarousel } from "@/features/invoices/components/template-carousel";
import { DocumentTaxPanel } from "@/features/documents/components/document-tax-panel";
import {
  calculateInvoiceTotals,
  calculateLineSubtotal,
  resolveDiscountAmount,
  type DiscountMode,
} from "@/lib/calculator";
import type { ClientListItem } from "@/lib/clients";
import { formatClientAddress } from "@/lib/clients";
import { CURRENCY_OPTIONS } from "@/lib/geo/countries";
import { localIsoDate, normalizeDraftDate } from "@/lib/draft-dates";
import {
  flattenSectionsToLineItems,
  groupLineItemsIntoSections,
} from "@/lib/line-item-sections";
import type { AiApplyMeta, InvoiceDraft } from "@/lib/schemas/invoice";
import { AiSourceNotesPanel } from "@/features/invoices/components/ai-source-notes-panel";
import { DocumentCustomFieldsForm } from "@/features/custom-fields/components/document-custom-fields-form";
import {
  normalizeCustomFieldDefinitions,
  normalizeCustomFieldValues,
  prepareCustomFieldsForSave,
  seedCustomFieldDefaults,
} from "@/lib/custom-fields";
import type { CustomFieldDefinition, CustomFieldValues } from "@/lib/schemas/custom-fields";
import type { CompanyFxSettings, FxRateSource } from "@/lib/schemas/fx-settings";
import type { AppliedTax, CompanyTaxRate } from "@/lib/schemas/tax-rates";
import {
  appliedTaxesFromAiRate,
  getDefaultTaxRate,
  primaryTaxRate,
  resolveAppliedTaxes,
} from "@/lib/tax-rates";
import { throwIfApiError, toastApiError } from "@/lib/billing/plan-api-error";
import type { TemplateSummary } from "@/lib/templates";
import {
  fetchUnbilledTimeEntries,
  timeEntriesToLineItems,
} from "@/lib/time-tracking/fetch-unbilled";

const BASE_STEPS: FormStep[] = [
  { id: "template", title: "Template", description: "Pick a design for this estimate." },
  { id: "client", title: "Client", description: "Who this estimate is for." },
  { id: "details", title: "Details", description: "Dates and currency for this estimate." },
  { id: "items", title: "Line items", description: "Sections and line items for this estimate." },
  { id: "notes", title: "Notes", description: "Project scope and terms for this estimate." },
];

export type EstimateInitialValues = {
  clientId?: string | null;
  templateId?: string | null;
  clientName?: string;
  clientEmail?: string | null;
  clientPhone?: string | null;
  clientAddress?: string | null;
  scope?: string | null;
  notes?: string | null;
  customFields?: CustomFieldValues | null;
  currency?: string;
  issueDate?: string;
  validUntil?: string | null;
  taxRate?: number;
  taxes?: AppliedTax[] | null;
  taxInclusive?: boolean;
  taxCompound?: boolean;
  exchangeRate?: number | null;
  exchangeRateDate?: string | null;
  exchangeRateSource?: "ecb" | "open-er" | "manual" | null;
  exchangeRateLocked?: boolean;
  discount?: number;
  lineItems?: Array<
    LineItemInput & {
      sectionTitle?: string | null;
      sectionSortOrder?: number;
    }
  >;
};

type EstimateCreatorProps = {
  title?: string;
  description?: string;
  currency: string;
  homeCurrency?: string;
  companyTaxRates?: CompanyTaxRate[];
  taxInclusiveDefault?: boolean;
  taxCompoundDefault?: boolean;
  fxSettings?: Partial<CompanyFxSettings> | null;
  company: PreviewCompany;
  clients?: ClientListItem[];
  customFieldDefinitions?: CustomFieldDefinition[];
  templates?: TemplateSummary[];
  initialClientId?: string;
  initialProjectId?: string;
  defaultTemplateId?: string;
  estimateId?: string;
  estimateNumber?: string;
  initialValues?: EstimateInitialValues;
  autoOpenTimeDialog?: boolean;
  preselectedTimeEntryIds?: string[];
};

export function EstimateCreator({
  title = "New estimate",
  description = "Use the form or describe the job in your own words.",
  currency: defaultCurrency,
  homeCurrency,
  companyTaxRates = [],
  taxInclusiveDefault = false,
  taxCompoundDefault = false,
  fxSettings,
  company,
  clients = [],
  customFieldDefinitions = [],
  templates = [],
  initialClientId,
  initialProjectId,
  defaultTemplateId,
  estimateId,
  estimateNumber,
  initialValues,
  autoOpenTimeDialog = false,
  preselectedTimeEntryIds = [],
}: EstimateCreatorProps) {
  const router = useRouter();
  const resolvedHomeCurrency = homeCurrency ?? defaultCurrency;
  const [activeEstimateId, setActiveEstimateId] = useState(estimateId);
  const [leaveAfterSave, setLeaveAfterSave] = useState(false);
  const isEditing = Boolean(activeEstimateId);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTemplateId, setPreviewTemplateId] = useState<string | null>(null);
  const [selectedClientId, setSelectedClientId] = useState(
    initialValues?.clientId ?? initialClientId ?? "",
  );
  const [projectId] = useState(initialProjectId ?? "");
  const [templateId, setTemplateId] = useState(
    initialValues?.templateId ?? defaultTemplateId ?? templates[0]?.id ?? "",
  );
  const [clientName, setClientName] = useState(initialValues?.clientName ?? "");
  const [clientEmail, setClientEmail] = useState(initialValues?.clientEmail ?? "");
  const [clientPhone, setClientPhone] = useState(initialValues?.clientPhone ?? "");
  const [clientAddress, setClientAddress] = useState(initialValues?.clientAddress ?? "");
  const [scope, setScope] = useState(initialValues?.scope ?? "");
  const [notes, setNotes] = useState(initialValues?.notes ?? "");
  const [customFields, setCustomFields] = useState<CustomFieldValues>(() => {
    const existing = normalizeCustomFieldValues(initialValues?.customFields);
    if (initialValues?.customFields != null) return existing;
    return seedCustomFieldDefaults(
      normalizeCustomFieldDefinitions(customFieldDefinitions),
      "estimate",
      existing,
    );
  });
  const fieldDefinitions = useMemo(
    () => normalizeCustomFieldDefinitions(customFieldDefinitions),
    [customFieldDefinitions],
  );
  const [currency, setCurrency] = useState(initialValues?.currency ?? defaultCurrency);
  const [issueDate, setIssueDate] = useState(
    initialValues?.issueDate?.slice(0, 10) ?? localIsoDate(),
  );
  const [validUntil, setValidUntil] = useState(
    initialValues?.validUntil?.slice(0, 10) ?? "",
  );
  const [taxes, setTaxes] = useState<AppliedTax[]>(() => {
    const fromInitial = resolveAppliedTaxes({
      taxes: initialValues?.taxes,
      taxRate: initialValues?.taxRate,
    });
    if (fromInitial.length > 0 || isEditing || initialValues) return fromInitial;
    const def = getDefaultTaxRate(companyTaxRates);
    return def ? [{ id: def.id, name: def.name, rate: def.rate }] : [];
  });
  const [taxInclusive, setTaxInclusive] = useState(
    initialValues?.taxInclusive ?? taxInclusiveDefault,
  );
  const [taxCompound, setTaxCompound] = useState(
    initialValues?.taxCompound ?? taxCompoundDefault,
  );
  const [exchangeRate, setExchangeRate] = useState<number | null>(
    initialValues?.exchangeRate ?? null,
  );
  const [exchangeRateDate, setExchangeRateDate] = useState<string | null>(
    initialValues?.exchangeRateDate ?? null,
  );
  const [exchangeRateSource, setExchangeRateSource] = useState<FxRateSource | null>(
    initialValues?.exchangeRateSource ?? null,
  );
  const [exchangeRateLocked, setExchangeRateLocked] = useState(
    initialValues?.exchangeRateLocked ?? false,
  );
  const taxRate = primaryTaxRate(taxes) * 100;
  const [discountMode, setDiscountMode] = useState<DiscountMode>("amount");
  const [discountValue, setDiscountValue] = useState(initialValues?.discount ?? 0);
  const [sections, setSections] = useState<LineItemSectionInput<LineItemInput>[]>(() => {
    if (initialValues?.lineItems?.length) {
      return groupLineItemsIntoSections(initialValues.lineItems);
    }
    return createDefaultSections();
  });
  const [activeTab, setActiveTab] = useState("form");
  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [timeDialogOpen, setTimeDialogOpen] = useState(false);
  const [libraryDialogOpen, setLibraryDialogOpen] = useState(false);
  const [aiSourceNotes, setAiSourceNotes] = useState<string | null>(null);

  const canAddFromTime = Boolean(selectedClientId) && !isEditing;

  const isDirty = useMemo(() => {
    if (isEditing || leaveAfterSave) return false;
    return Boolean(
      selectedClientId ||
        clientName.trim() ||
        clientEmail.trim() ||
        clientPhone.trim() ||
        clientAddress.trim() ||
        scope.trim() ||
        notes.trim() ||
        Object.values(customFields).some((value) => value.trim()) ||
        taxes.length > 0 ||
        taxInclusive !== taxInclusiveDefault ||
        taxCompound !== taxCompoundDefault ||
        discountValue !== 0 ||
        aiSourceNotes ||
        sections.some(
          (section) =>
            section.title.trim() || section.items.some(lineItemHasContent),
        ),
    );
  }, [
    isEditing,
    leaveAfterSave,
    selectedClientId,
    clientName,
    clientEmail,
    clientPhone,
    clientAddress,
    scope,
    notes,
    customFields,
    taxes,
    taxInclusive,
    taxInclusiveDefault,
    taxCompound,
    taxCompoundDefault,
    discountValue,
    aiSourceNotes,
    sections,
  ]);

  const {
    leaveDialogOpen,
    confirmLeave,
    cancelLeave,
    allowNextNavigation,
  } = useUnsavedChangesGuard({ enabled: isDirty && !saving });

  const steps = useMemo(
    () => (templates.length > 0 ? BASE_STEPS : BASE_STEPS.filter((s) => s.id !== "template")),
    [templates.length],
  );
  const currentStepId = steps[step]?.id;
  const isLastStep = step === steps.length - 1;

  const lineItems = useMemo(
    () => flattenSectionsToLineItems(sections),
    [sections],
  );
  const lineItemsForTotals = lineItems.map((item) => ({
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    taxable: item.taxable !== false,
  }));
  const subtotal = calculateLineSubtotal(lineItemsForTotals);
  const discountAmount = resolveDiscountAmount(subtotal, discountMode, discountValue);
  const totals = calculateInvoiceTotals({
    lineItems: lineItemsForTotals,
    taxes: taxes.map((tax) => ({ name: tax.name, rate: tax.rate })),
    taxRate: taxRate / 100,
    discount: discountAmount,
    taxInclusive,
    taxCompound,
  });

  const clientItems = useMemo(
    () => [
      { value: "__manual__", label: "Enter manually" },
      ...clients.map((client) => ({ value: client.id, label: client.name })),
    ],
    [clients],
  );

  const currencyItems = useMemo(
    () => CURRENCY_OPTIONS.map((option) => ({ value: option.value, label: option.label })),
    [],
  );

  const activePreviewTemplateId = previewTemplateId ?? templateId;
  const previewTemplate = useMemo(
    () => templates.find((template) => template.id === activePreviewTemplateId),
    [templates, activePreviewTemplateId],
  );

  function openOwnPreview() {
    setPreviewTemplateId(null);
    setPreviewOpen(true);
  }

  function openTemplatePreview(id: string) {
    setPreviewTemplateId(id);
    setPreviewOpen(true);
  }

  function applyClient(client: ClientListItem) {
    setClientName(client.name);
    setClientEmail(client.email ?? "");
    setClientPhone(client.phone ?? "");
    setClientAddress(formatClientAddress(client));
  }

  function handleClientSelect(clientId: string) {
    setSelectedClientId(clientId);
    if (!clientId) return;
    const client = clients.find((c) => c.id === clientId);
    if (client) applyClient(client);
  }

  useEffect(() => {
    if (!initialClientId) return;
    if (initialValues?.clientName) return;
    const client = clients.find((c) => c.id === initialClientId);
    if (client) {
      setSelectedClientId(client.id);
      applyClient(client);
    }
  }, [initialClientId, clients, initialValues?.clientName]);

  const itemsStepIndex = useMemo(() => steps.findIndex((s) => s.id === "items"), [steps]);
  const preselectedTimeIdsKey = useMemo(
    () => preselectedTimeEntryIds.join(","),
    [preselectedTimeEntryIds],
  );

  useEffect(() => {
    if (isEditing || !autoOpenTimeDialog || !selectedClientId || itemsStepIndex < 0) return;
    setStep(itemsStepIndex);
    setTimeDialogOpen(true);
  }, [isEditing, autoOpenTimeDialog, selectedClientId, itemsStepIndex]);

  useEffect(() => {
    if (isEditing || !preselectedTimeIdsKey || itemsStepIndex < 0) return;

    let cancelled = false;

    void (async () => {
      try {
        const entries = await fetchUnbilledTimeEntries({
          ids: preselectedTimeIdsKey.split(",").filter(Boolean),
          projectId: projectId || undefined,
          clientId: selectedClientId || undefined,
        });
        if (cancelled || entries.length === 0) return;

        const items = timeEntriesToLineItems(entries, "per_task");
        setSections((current) => {
          const usedIds = new Set(
            current.flatMap((section) =>
              section.items.flatMap((item) => item.timeEntryIds ?? []),
            ),
          );
          const freshItems = items.filter(
            (item) => !item.timeEntryIds?.some((id) => usedIds.has(id)),
          );
          if (freshItems.length === 0) return current;
          return appendItemsToLastSection(current, freshItems);
        });
        setStep(itemsStepIndex);
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : "Could not load time entries");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isEditing, preselectedTimeIdsKey, itemsStepIndex, projectId, selectedClientId]);

  function applyDraft(draft: InvoiceDraft, meta?: AiApplyMeta) {
    const linesOnly = meta?.extraction_mode === "lines_only";

    if (meta?.sourceNotes?.trim()) {
      setAiSourceNotes(meta.sourceNotes.trim());
    }

    if (!linesOnly) {
      setSelectedClientId("");
      setClientName(draft.client_name);
      setClientEmail(draft.client_email ?? "");
      setClientPhone(draft.client_phone ?? "");
      setClientAddress(draft.client_address ?? "");
      setNotes(draft.notes ?? "");
      setCurrency(draft.currency ?? defaultCurrency);
      if ((draft.tax_rate ?? 0) > 0) {
        setTaxes(appliedTaxesFromAiRate(draft.tax_rate ?? 0, companyTaxRates));
      }
      setDiscountMode("amount");
      setDiscountValue(draft.discount ?? 0);
      if (draft.issue_date) {
        const issue = normalizeDraftDate(draft.issue_date);
        if (issue) setIssueDate(issue);
      }
      if (draft.due_date) {
        const due = normalizeDraftDate(draft.due_date);
        if (due) setValidUntil(due);
      }
    } else {
      if (draft.notes) {
        setNotes((current) => (current.trim() ? `${current.trim()}\n${draft.notes}` : draft.notes ?? ""));
      }
      if ((draft.tax_rate ?? 0) > 0) {
        setTaxes(appliedTaxesFromAiRate(draft.tax_rate ?? 0, companyTaxRates));
      }
      if ((draft.discount ?? 0) > 0) {
        setDiscountMode("amount");
        setDiscountValue(draft.discount ?? 0);
      }
    }

    setSections(
      draft.sections.map((section) => ({
        key: crypto.randomUUID(),
        title: section.title?.trim() ?? "",
        items: section.items.map((item) => ({
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unit_price,
        })),
      })),
    );
    setActiveTab("form");
    const nextStep = steps.findIndex((s) => s.id === (linesOnly ? "items" : "client"));
    setStep(nextStep >= 0 ? nextStep : 0);
  }

  function handleAddFromTime(items: LineItemInput[]): boolean {
    let added = false;

    setSections((current) => {
      const usedIds = new Set(
        current.flatMap((section) =>
          section.items.flatMap((item) => item.timeEntryIds ?? []),
        ),
      );
      const freshItems = items
        .map((item) => ({
          ...item,
          timeEntryIds: item.timeEntryIds?.filter((id) => !usedIds.has(id)),
        }))
        .filter((item) => (item.timeEntryIds?.length ?? 0) > 0);

      if (freshItems.length === 0) {
        toast.error("Those hours are already on this estimate");
        return current;
      }

      added = true;
      return appendItemsToLastSection(current, freshItems);
    });

    return added;
  }

  function handleAddFromLibrary(items: LineItemInput[]) {
    setSections((current) => appendItemsToLastSection(current, items));
  }

  function buildPayload() {
    return {
      clientId: selectedClientId || undefined,
      projectId: projectId || undefined,
      templateId: templateId || undefined,
      clientName,
      clientEmail: clientEmail || undefined,
      clientPhone: clientPhone || undefined,
      clientAddress: clientAddress || undefined,
      scope,
      notes,
      customFields,
      currency,
      issueDate: issueDate ? new Date(issueDate).toISOString() : undefined,
      validUntil: validUntil ? new Date(validUntil).toISOString() : undefined,
      taxRate: taxRate / 100,
      taxes,
      taxInclusive,
      taxCompound,
      exchangeRate,
      exchangeRateDate,
      exchangeRateSource,
      exchangeRateLocked,
      discount: discountAmount,
      lineItems: flattenSectionsToLineItems(sections).map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        taxable: item.taxable !== false,
        sortOrder: item.sortOrder,
        sectionTitle: item.sectionTitle,
        sectionSortOrder: item.sectionSortOrder,
      })),
    };
  }

  async function handleSave(downloadAfter = false) {
    const preparedFields = prepareCustomFieldsForSave(
      fieldDefinitions,
      "estimate",
      customFields,
    );
    if (!preparedFields.ok) {
      toast.error(preparedFields.error);
      const notesIndex = steps.findIndex((item) => item.id === "notes");
      if (notesIndex >= 0) setStep(notesIndex);
      return;
    }

    setSaving(true);
    try {
      const creating = !estimateId;
      const url = activeEstimateId ? `/api/estimates/${activeEstimateId}` : "/api/estimates";
      const response = await fetch(url, {
        method: activeEstimateId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Failed to save estimate");

      const id = activeEstimateId ?? data.estimate.id;

      allowNextNavigation();
      setLeaveAfterSave(true);
      if (!activeEstimateId) {
        setActiveEstimateId(id);
      }

      if (!creating) {
        toast.success("Estimate updated");
        router.push(`/estimates/${id}`);
        router.refresh();
        return;
      }

      toast.success(
        downloadAfter ? "Estimate created — opening download…" : "Estimate created",
      );
      window.location.assign(
        downloadAfter ? `/estimates/${id}?download=pdf` : `/estimates/${id}`,
      );
    } catch (error) {
      setLeaveAfterSave(false);
      toast.error(error instanceof Error ? error.message : "Could not save estimate.");
    } finally {
      setSaving(false);
    }
  }

  function handleDownloadOnly() {
    if (!activeEstimateId) return;
    allowNextNavigation();
    setLeaveAfterSave(true);
    window.location.assign(`/estimates/${activeEstimateId}?download=pdf`);
  }

  const formBody = (
    <div className="space-y-6">
      <FormStepProgress steps={steps} step={step} onStepChange={setStep} />

      {aiSourceNotes && (
        <AiSourceNotesPanel notes={aiSourceNotes} onDismiss={() => setAiSourceNotes(null)} />
      )}

      {currentStepId === "template" && (
        <TemplateCarousel
          templates={templates}
          value={templateId}
          onChange={setTemplateId}
          onPreview={openTemplatePreview}
          kind="estimate"
          company={company}
          currency={currency}
          customFieldDefinitions={fieldDefinitions}
        />
      )}

      {currentStepId === "client" && (
        <div className="space-y-4">
          {clients.length > 0 && (
            <SearchableSelect
              id="existing-client"
              label="Existing client"
              value={selectedClientId || "__manual__"}
              options={clientItems}
              onChange={(value) => handleClientSelect(value === "__manual__" ? "" : value)}
              placeholder="Select a saved client"
              description="Pick a saved client to auto-fill their details, or enter them manually below."
            />
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              label="Client name"
              id="client-name"
              value={clientName}
              onChange={setClientName}
              required
              placeholder="Client or company name"
            />
            <FormField
              label="Client email"
              id="client-email"
              type="email"
              value={clientEmail}
              onChange={setClientEmail}
              placeholder="client@example.com"
            />
            <PhoneInput
              id="client-phone"
              label="Client phone"
              value={clientPhone}
              country={
                clients.find((c) => c.id === selectedClientId)?.country ||
                company.country ||
                "US"
              }
              onChange={setClientPhone}
            />
            <FormField
              label="Client address"
              id="client-address"
              value={clientAddress}
              onChange={setClientAddress}
              placeholder="Billing address"
            />
          </div>
        </div>
      )}

      {currentStepId === "details" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="issue-date">Issue date</FieldLabel>
            <FieldContent>
              <DatePicker
                id="issue-date"
                value={issueDate}
                onChange={setIssueDate}
                placeholder="Select issue date"
              />
            </FieldContent>
          </Field>
          <Field>
            <FieldLabel htmlFor="valid-until">Valid until</FieldLabel>
            <FieldContent>
              <DatePicker
                id="valid-until"
                value={validUntil}
                onChange={setValidUntil}
                placeholder="Select valid until date"
              />
            </FieldContent>
          </Field>
          <SearchableSelect
            id="currency"
            label="Currency"
            value={currency}
            options={currencyItems}
            onChange={(value) => value && setCurrency(value)}
            placeholder="Select currency"
          />
        </div>
      )}

      {currentStepId === "items" && (
        <div className="space-y-4">
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setLibraryDialogOpen(true)}
            >
              <PackageIcon className="size-4" />
              Add from library
            </Button>
            {canAddFromTime ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => setTimeDialogOpen(true)}
              >
                <ClockIcon className="size-4" />
                Add from unbilled time
              </Button>
            ) : null}
          </div>
          <FormSection title="Line items">
            <InvoiceLineItems
              sections={sections}
              onChange={setSections}
              currency={currency}
            />
          </FormSection>
          <DocumentTaxPanel
            companyTaxRates={companyTaxRates}
            taxes={taxes}
            onTaxesChange={setTaxes}
            taxInclusive={taxInclusive}
            onTaxInclusiveChange={setTaxInclusive}
            taxCompound={taxCompound}
            onTaxCompoundChange={setTaxCompound}
            currency={currency}
            homeCurrency={resolvedHomeCurrency}
            exchangeRate={exchangeRate}
            onExchangeRateChange={setExchangeRate}
            exchangeRateDate={exchangeRateDate}
            exchangeRateSource={exchangeRateSource}
            onExchangeMetaChange={(meta) => {
              setExchangeRateDate(meta.date);
              setExchangeRateSource(meta.source);
            }}
            exchangeRateLocked={exchangeRateLocked}
            onExchangeRateLockedChange={setExchangeRateLocked}
            rateAsOfDate={issueDate || null}
            fxSettings={fxSettings}
          />
          <DiscountField
            mode={discountMode}
            value={discountValue}
            currency={currency}
            onModeChange={setDiscountMode}
            onValueChange={setDiscountValue}
          />
          <InvoiceTotalsSummary
            currency={currency}
            totals={totals}
            discount={discountAmount}
            taxInclusive={taxInclusive}
          />
        </div>
      )}

      {currentStepId === "notes" && (
        <div className="space-y-6">
          <DocumentCustomFieldsForm
            kind="estimate"
            definitions={fieldDefinitions}
            values={customFields}
            onChange={setCustomFields}
          />
          <Field>
            <FieldLabel htmlFor="scope">Project scope</FieldLabel>
            <FieldContent>
              <Textarea
                id="scope"
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                rows={4}
                placeholder="What work is included — deliverables, assumptions, what’s out of scope..."
              />
            </FieldContent>
          </Field>
          <Field>
            <FieldLabel htmlFor="notes">Terms &amp; notes</FieldLabel>
            <FieldContent>
              <Textarea
                id="notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={5}
                placeholder="Validity, payment terms, exclusions, or other conditions..."
              />
            </FieldContent>
          </Field>
        </div>
      )}
    </div>
  );

  const formFooter = (
    <div className="flex w-full flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <div className="flex gap-2">
        {step > 0 && (
          <Button
            type="button"
            variant="outline"
            className="flex-1 sm:flex-none"
            disabled={saving}
            onClick={() => setStep((value) => value - 1)}
          >
            Back
          </Button>
        )}
        {!isLastStep && (
          <Button
            type="button"
            className="flex-1 sm:flex-none"
            disabled={saving}
            onClick={() => setStep((value) => value + 1)}
          >
            Continue
          </Button>
        )}
      </div>
      {isLastStep ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button
            type="button"
            variant="outline"
            className="w-full sm:w-auto"
            onClick={openOwnPreview}
          >
            <EyeIcon className="size-4" />
            Preview
          </Button>
          {!estimateId && !activeEstimateId ? (
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() => handleSave(true)}
              disabled={saving || !clientName.trim()}
            >
              {saving ? "Creating..." : "Create & download PDF"}
            </Button>
          ) : null}
          {!estimateId && activeEstimateId ? (
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={handleDownloadOnly}
              disabled={saving}
            >
              Download PDF
            </Button>
          ) : null}
          <Button
            className="w-full sm:w-auto"
            onClick={() => handleSave(false)}
            disabled={saving || !clientName.trim()}
          >
            {saving
              ? isEditing
                ? "Saving..."
                : "Creating..."
              : isEditing
                ? "Save changes"
                : "Create estimate"}
          </Button>
        </div>
      ) : null}
    </div>
  );

  const previewDrawer = (
    <DocumentPreviewDrawer
      open={previewOpen}
      onOpenChange={setPreviewOpen}
      kind="estimate"
      company={company}
      templateSlug={previewTemplate?.slug}
      templateName={previewTemplate?.name}
      isSelected={previewTemplate?.id === templateId}
      onUseTemplate={() => {
        if (previewTemplate) setTemplateId(previewTemplate.id);
        setPreviewTemplateId(null);
      }}
      number={estimateNumber ?? "DRAFT"}
      client={{
        name: clientName,
        email: clientEmail,
        phone: clientPhone,
        address: clientAddress,
      }}
      issueDate={issueDate}
      expiryDate={validUntil}
      currency={currency}
      notes={notes}
      scope={scope}
      customFields={customFields}
      customFieldDefinitions={fieldDefinitions}
      items={lineItems}
      totals={totals}
      taxRate={taxRate}
      taxInclusive={taxInclusive}
      taxes={totals.taxBreakdown.map((line) => ({
        name: line.name,
        rate: line.rate,
        amount: line.amount,
      }))}
      discount={discountAmount}
    />
  );

  const timeDialog = canAddFromTime ? (
    <AddUnbilledTimeDialog
      open={timeDialogOpen}
      onOpenChange={setTimeDialogOpen}
      clientId={selectedClientId}
      clientName={clientName || clients.find((c) => c.id === selectedClientId)?.name || "Client"}
      currency={currency}
      projectId={projectId || undefined}
      documentKind="estimate"
      onAdd={handleAddFromTime}
      initialSelectedIds={
        preselectedTimeEntryIds.length > 0 ? preselectedTimeEntryIds : undefined
      }
    />
  ) : null;

  const libraryDialog = (
    <AddFromLibraryDialog
      open={libraryDialogOpen}
      onOpenChange={setLibraryDialogOpen}
      currency={currency}
      onAdd={handleAddFromLibrary}
    />
  );

  const leaveDialog = (
    <UnsavedChangesDialog
      open={leaveDialogOpen}
      onOpenChange={(open) => {
        if (!open) cancelLeave();
      }}
      onConfirmLeave={confirmLeave}
      title="Leave estimate?"
      description="You have an unfinished estimate. If you leave now, your progress will be lost."
    />
  );

  if (isEditing) {
    return (
      <>
        <FormCard footer={formFooter}>{formBody}</FormCard>
        {previewDrawer}
        {timeDialog}
        {libraryDialog}
        {leaveDialog}
      </>
    );
  }

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab}>
      <PageHeader
        title={title}
        description={description}
        actions={
          <TabsList variant="segment" className="w-full sm:w-auto">
            <TabsTrigger value="form">Form</TabsTrigger>
            <TabsTrigger value="ai">Describe with AI</TabsTrigger>
          </TabsList>
        }
      />

      <TabsContent value="ai">
        <FormCard>
          <AiDocumentParseTab
            variant="estimate"
            onDraft={applyDraft}
            knownClientName={clientName || undefined}
            preferLinesOnly={Boolean(selectedClientId || clientName.trim())}
          />
        </FormCard>
      </TabsContent>

      <TabsContent value="form">
        <FormCard footer={formFooter}>{formBody}</FormCard>
      </TabsContent>

      {previewDrawer}
      {timeDialog}
      {libraryDialog}
      {leaveDialog}
    </Tabs>
  );
}
