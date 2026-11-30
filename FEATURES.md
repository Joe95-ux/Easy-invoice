# Invoice Desk — Feature roadmap

Uncommitted tracking file for planned and in-progress product features.

## Status legend

| Status | Meaning |
|--------|---------|
| Done | Shipped in codebase |
| In progress | Partially implemented |
| Planned | Not started |

---

## Priority features

### 1. Estimate → invoice (one click)

**Status:** Done

Copy an estimate's client, line items, tax, discount, template, and notes into a new invoice. Marks the estimate accepted and links the two documents.

| Piece | Location |
|-------|----------|
| Service | `apps/web/src/lib/estimate-service.ts` — `convertEstimateToInvoice` |
| API | `POST /api/estimates/[id]/convert-to-invoice` |
| UI | `EstimateActions` — "Convert to invoice" / "View invoice" |

---

### 2. Client-facing document links + viewed tracking

**Status:** Done

Shareable public URLs for invoices and estimates. Opening the link marks the document as viewed (when status is `SENT`).

| Piece | Location |
|-------|----------|
| Schema | `publicToken`, `viewedAt` on `Invoice` and `Estimate` |
| Public pages | `/view/invoices/[token]`, `/view/estimates/[token]` |
| Public PDF | `GET /api/public/invoices/[token]/pdf`, `GET /api/public/estimates/[token]/pdf` |
| Estimate respond | `POST /api/public/estimates/[token]/respond` — accept / decline |
| Share link API | `GET /api/invoices/[id]/share-link`, `GET /api/estimates/[id]/share-link` |
| UI | `DocumentShareButton` on invoice & estimate actions |
| Email | Send emails include view link |

---

### 3. Stripe Pay now on invoices

**Status:** Done (Stripe Connect Express)

Companies connect their own Stripe Express account in Settings. Clients pay the public invoice with Checkout. Funds transfer to the company’s Stripe (`transfer_data.destination`) with **no Invoice Desk application fee**. Signed webhook records a `CARD` payment and updates status.

| Piece | Location |
|-------|----------|
| Schema | `Company.stripeConnectedAccountId` + capability flags; `InvoicePayment.stripeCheckoutSessionId` / `stripePaymentIntentId` |
| Connect | `POST/GET /api/stripe/connect`, Settings → Card payments |
| Checkout | `POST /api/public/invoices/[token]/checkout` |
| Webhook | `/api/webhooks/stripe` (`checkout.session.completed` + `account.updated`) |
| UI | Public invoice **Pay** button |

Scan-to-pay QR (external links) remains available alongside Connect.

---

### 3b. Pro subscription billing (SaaS)

**Status:** Done

Platform Stripe Checkout + Customer Portal for upgrading the company plan (separate from Connect invoice pay).

| Piece | Location |
|-------|----------|
| Helpers | `lib/stripe-billing.ts` |
| API | `GET/POST /api/stripe/billing` (checkout + portal), `POST /api/stripe/billing/confirm` |
| Webhook | `/api/webhooks/stripe` sets `Company.plan` from Price IDs / lookup keys |
| Limits | `lib/billing/entitlements.ts` — Free: 20 invoices/mo, 2 companies, 2 members, 5 workspace QR codes (invoice scan-to-pay extra); manual payment ledger on Free. Pro-only: branding, email invoices and estimates, recurring, payment plans, collections, QR scan history |
| UI | Settings → Billing; sidebar Upgrade / Manage billing |
| Env | `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_YEARLY`, `STRIPE_PRO_TRIAL_DAYS` |

---

### 4. Automatic overdue + payment reminders

**Status:** Done

Company-level reminder schedule, daily cron, manual remind, per-invoice pause, audit log. Same cron also expires past-`validUntil` estimates, sends estimate follow-ups, and issues due recurring invoices.

| Piece | Location |
|-------|----------|
| Schema | `InvoiceReminder`, `EstimateReminder`, company reminder fields, `remindersPaused` |
| Cron | `GET /api/cron/invoice-reminders` (invoices + estimates + recurring) |
| Settings | `ReminderSettingsSection` (invoices + estimate follow-ups) |
| UI | Invoice/estimate detail reminders; public accept blocked when expired |

---

### 5. Time tracking (v1)

**Status:** Done

Manual time logs, unbilled hours → invoice line items, Toggl/Clockify import, default hourly rate in settings, draft invoice edit support.

| Piece | Location |
|-------|----------|
| Schema | `TimeEntry`, `Company.defaultHourlyRate`, `externalSource` / `externalId` |
| Page | `/time` |
| Import | `POST /api/time-entries/import` (Toggl, Clockify) |
| Live timer | `GET/POST/PATCH/DELETE /api/time-timer`, `POST /api/time-timer/stop` |
| Invoice | `AddUnbilledTimeDialog` on create + draft edit |

#### Time tracking — later phases

| Phase | Scope | Status |
|-------|--------|--------|
| **A — Import** | Toggl Track + Clockify one-time import | Done |
| **B — Live timer** | Start/stop timer in app, background-friendly logging, optional reminders to stop | Done |
| **C — Full time product** | Approvals, payroll, mobile timer widgets, deep project accounting | Planned (out of scope) |

**B (live timer)** — build when users ask for “track as I work” without leaving Invoice Desk. Keep lightweight: one active timer per user, client + description, persist on stop.

**C (full time product)** — do not build; competes with Toggl/Harvest. Prefer deeper **A** integrations (Harvest, etc.) if import demand appears. Lightweight **Projects / jobs** (below) are in core; they are not a Harvest replacement.

---

### 5b. Billing follow-ups

**Status:** Done

Company-scoped checklist + calendar for invoice/estimate follow-through (not a general todo app). Manual items must link a client, invoice, or estimate. Auto-suggestions cover overdue / due-soon invoices and expiring estimates. Drag to reorder open items. Optional assignee, filters, inline edit, and dashboard attention banner. Open items auto-close when the linked invoice is paid or estimate is accepted.

| Piece | Location |
|-------|----------|
| Schema | `FollowUp`, `FollowUpStatus`, `FollowUpSource` |
| Page | `/follow-ups` (Workspace nav) |
| API | `GET/POST /api/follow-ups`, `PATCH/DELETE /api/follow-ups/[id]`, `POST /api/follow-ups/reorder`, `POST /api/follow-ups/sync` |
| UI | Checklist + month calendar; filters; edit dialog; assignee; “Add follow-up” on invoice/estimate actions |
| Auto-close | Invoice paid / estimate accepted → `resolveFollowUpsForInvoice` / `resolveFollowUpsForEstimate`. Auto “due soon” items are **promoted** to overdue (stay open) when the due date passes — not marked Done while unpaid. |
| Dashboard | Due today + overdue counts via `getFollowUpActionCounts` |

---

### 5d. Client retention outreach (win-back)

**Status:** Done (v1)

Retention follow-ups — not a Mailchimp clone. One-off personalized emails to segments built from data Invoice Desk already has (paid clients, quiet clients, open estimates). Framed as **win more from people who already know you**, with marketing opt-in, unsubscribe, and send caps.

#### Product principles

- Sell retention / win-back, not “campaigns” or retargeting ads.
- Segments from existing clients only (no lead-gen funnel in v1).
- Explicit marketing consent + one-click unsubscribe on every message.
- Hard recipient caps; Pro-gated send (same bar as emailing invoices).

#### v1 scope

| Piece | Notes |
|-------|--------|
| Consent | `Client.marketingOptIn` (default true for existing SMB contacts; editable on client; cleared by unsubscribe) |
| Segments | Paid clients · Inactive 60+ days · Open estimates · All reachable |
| Compose | Subject + short personal message (`{{name}}`, `{{company}}`) |
| Send | One-off blast to segment (Pro; max 200). Queued after the request returns, in batches of 8, so a long list is not cut off by a timeout |
| Log | Campaign totals, plus each recipient’s status and error |
| Unsubscribe | Signed public link `/unsubscribe/[token]` |
| Follow-up | Optional one note, 7/14/30/60 days later, only if that person has no new invoice activity and is still opted in; cancellable from send history before it issues |

#### Out of scope (later)

Multi-step drips, A/B tests, open/click analytics suite, SMS, arbitrary audience builders, QR lead capture → marketing list.

| Piece | Location |
|-------|----------|
| Schema | `Client.marketingOptIn` / opt-in timestamps; `RetentionCampaign`; `RetentionCampaignSend` |
| Lib | `lib/retention/segments.ts`, `service.ts`, `dispatch.ts`, `unsubscribe.ts` |
| API | `GET /api/retention/segments`, `GET/POST /api/retention/campaigns`, `POST /api/public/unsubscribe` |
| UI | `/retention` (Workspace nav); marketing opt-in on client form; `/unsubscribe/[token]` |
| Email | `sendRetentionEmail` + List-Unsubscribe header + footer link |
| Gate | Pro (`email_invoices`); max 200 recipients per send |

---

### 5c. Projects (jobs)

**Status:** Done

Lightweight job containers linking a client to estimates, invoices, time, expenses, and intake forms. Estimate accept can create/attach a project; unbilled time and billable expenses invoice from the project. Details (name, client, status, dates, budget, notes) are editable after create. Forms have a simple dialog editor plus an **advanced builder** (drag-and-drop canvas, field library, inspector, templates, undo/redo, autosave, validation, conditionals, multi-page fill, branding).

| Piece | Location |
|-------|----------|
| Schema | `Project`, `ProjectExpense`, project forms / submissions (`thankYouMessage`) |
| Lib | `lib/projects.ts`, `lib/project-expenses.ts`, `lib/project-forms.ts`, `lib/form-runtime.ts`, `lib/schemas/project*.ts` |
| API | `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/[id]`, expenses + forms subroutes |
| UI | `/projects`, `/projects/new`, `/projects/[id]` (Edit dialog, status select, financial summary, time/expenses/forms) |
| Forms | Simple: `FormFieldsEditor` dialog; Advanced: `/projects/[id]/forms/[formId]/edit` |
| Public fill | `/f/[token]` — multi-page, visibility rules, company logo/`brandColor`, thank-you message |
| Pipeline | Estimate → project; project → new estimate/invoice; unbilled time/expenses → invoice |

---

### 6. Saved products / services library

**Status:** Done

Company-scoped catalog of reusable products/services. Add items to invoices and estimates from the line-items step without retyping description, qty, or price. Values are copied onto the document (no live link back to the catalog).

| Piece | Location |
|-------|----------|
| Schema | `Product` (`name`, `description`, `unitPrice`, `defaultQuantity`, `unit`) |
| Lib | `apps/web/src/lib/products.ts`, `lib/schemas/product.ts` |
| API | `GET/POST /api/products`, `GET/PATCH/DELETE /api/products/[id]` |
| Page | `/products` (Workspace nav) |
| UI | Products table + dialog; “Add from library” on invoice/estimate creators |

---

### 7. Duplicate invoice / estimate

**Status:** Done

Clone any invoice or estimate into a new draft with a fresh number.

---

### 7b. Company payment information

**Status:** Done

Structured payment methods (PayPal, Zelle, bank, etc.) in company settings; rendered above Terms & notes on invoices and estimates. Methods whose details are an `https://` URL can be used as scan-to-pay destinations on invoices.

---

### 7b-ii. Invoice scan-to-pay QR (own payment link)

**Status:** Done

Businesses attach **their own** payment URL (PayPal.me, Stripe Payment Link, Venmo, Square, etc.) to an invoice as a LINK QR. The printed code uses a stable `/q/[token]` short link that redirects to that URL. Easy-invoice does not process the payment. Duplicate and recurring invoices copy the QR (new token, same destination and design). Deleting an invoice soft-deletes the linked code so it does not linger in the workspace or count toward Free limits. Invoice emails include the payment URL when a QR exists.

| Piece | Location |
|-------|----------|
| Schema | `QrCode.invoiceId` |
| Lib | `apps/web/src/lib/invoice-payment-qr.ts` |
| API | `GET/POST/DELETE /api/invoices/[id]/payment-qr` |
| UI | `InvoicePaymentQrSection` on invoice detail; scan-to-pay card on the public invoice page |
| PDF | Designed QR (colors, logo, frames) embedded in payment information via `renderInvoiceHtmlForInvoice` |

---

### 7c. QR codes (Workspace)

**Status:** Done

Dynamic QR codes for links, PDFs, business cards (vCard), events, menus, Wi‑Fi,
socials, and coupons. The printed code
points to a stable short link (`/q/[token]`) so the destination can be edited and scans
are counted without reprinting. Multi-step creator (type → content → design) with color
presets, dot/corner styles, and optional center logo. Each code has a status —
**active**, **paused** (scan shows an "unavailable" page), or **deleted** (soft-deleted,
restorable). The list has a search box plus round filter/sort icon buttons: filter by
status + type, sort by most recent / most scanned / last modified / name. Codes can be
password protected — visitors hit a password gate at `/q/[token]` and, once unlocked, a
short-lived httpOnly cookie lets them through (passwords are scrypt-hashed, never exposed).

| Piece | Location |
|-------|----------|
| Schema | `QrCode` + `QrScan` models, `QrCodeType` / `QrCodeStatus` enums |
| Lib | `apps/web/src/lib/qr-codes/*` (service, design, render-svg, scans, content/vcard+ics, url) |
| API | `GET/POST /api/qr-codes`, `GET/PATCH/DELETE /api/qr-codes/[id]`, `PATCH /api/qr-codes/[id]/status`, `POST /api/qr-codes/upload` |
| Public | `/q/[token]` resolver (redirect, paused notice, password gate, or vCard/event/menu/wifi landing), `/q/[token]/unlock`, `/q/[token]/file` (gated PDF proxy), `/q/[token]/vcf`, `/q/[token]/ics` |
| UI | `features/qr-codes/*`, pages `/qr-codes`, `/qr-codes/new`, `/qr-codes/[id]/edit` (scan history on edit) |
| Sidebar | Collapsible **QR codes** group (Create QR code / QR codes) |

Out of scope: App Store / SMS / mailto types, static (non-short-link) QRs, scan webhooks, geo analytics, custom `/q` domain.

---

### 8. Custom fields (UI)

**Status:** Done

Company-defined field definitions (text, textarea, number, date, select, checkbox, email, url) for invoices and/or estimates. Settings UI supports drag-and-drop/keyboard reorder, description, default value, enabled/visible, required, show on invoice/estimate/PDF, inline add, and a create/edit drawer with live invoice/estimate preview. Values store on existing `Invoice.customFields` / `Estimate.customFields` JSON. Create/edit forms, detail pages, PDF/`{{custom_fields}}` and per-field `{{custom_field_<slug>}}`, convert estimate→invoice copy, recurring copy, disabled fields preserve values on old docs, and revision snapshots.

| Piece | Location |
|-------|----------|
| Schema | `Company.customFieldDefinitions`; values on `Invoice` / `Estimate` `customFields` |
| Lib | `lib/custom-fields.ts`, `lib/schemas/custom-fields.ts` |
| API | `GET/PATCH /api/company/custom-fields`; create/PATCH invoices & estimates |
| Settings | `/settings/custom-fields` |
| UI | Notes step on invoice/estimate creators; detail cards; PDF section |

---

### 9. Recurring invoices

**Status:** Done

Schedule invoices (weekly / monthly / quarterly / yearly) with pause/resume, **skip next**, end date or max occurrences, optional auto-send, and daily cron generation. Failed auto-sends set `lastError`, notify the team (`RECURRING_AUTO_SEND_FAILED`), and leave the draft invoice for manual send. Schedules are based on an existing invoice (copied client/lines/totals), matching common invoicing tools.

| Piece | Location |
|-------|----------|
| Schema | `RecurringInvoice`, `RecurringInvoiceLineItem`, `Invoice.recurringInvoiceId` |
| Service | `lib/recurring-invoices.ts` — `skipNextRecurringOccurrence`, auto-send notify |
| API | `GET/POST /api/recurring-invoices`, `GET/PATCH/DELETE /api/recurring-invoices/[id]` (`{ skipNext: true }` or `{ status }`), `POST …/generate`, `POST /api/invoices/[id]/make-recurring` |
| Cron | Included in `GET /api/cron/invoice-reminders` |
| UI | `/recurring-invoices` (right drawer: pick invoice + schedule), invoice **Make recurring**, schedule link on invoice detail |

---

### 9b. Collections co-pilot

**Status:** Done

Next-best-action on unpaid invoices from signals we already store (`sentAt`, `viewedAt`, due date, balance, installments) — not a full AR suite. **Get paid** shows one primary CTA (send / remind / chase / plan / follow-up) plus at most one helper. Payment plans and collections chase drafts are **Pro**; remind/send/follow-up stay available on Free. **The team** can offer/remove a plan from the invoice. **Clients** only see self-serve “Split into 2 / 3” when company policy `clientPaymentPlansEnabled` is on (Settings → Card payments; default off). Clients can always pay full, pay half, or pay the next installment when a plan exists. AI draft tone `collections` for firm chase emails.

| Piece | Location |
|-------|----------|
| Advice | `lib/collections/advice.ts` — `getCollectionsAdvice`, equal plan builder, checkout amount policy |
| Policy | `Company.clientPaymentPlansEnabled` (default false); `PATCH /api/company/payment-plan-policy` |
| Owner API | `POST/DELETE /api/invoices/[id]/payment-plan` (authenticated team member) |
| Public API | `POST /api/public/invoices/[token]/payment-plan` (403 unless policy on); checkout optional `amount` |
| Owner UI | `InvoiceGetPaidSection` / `InvoiceCollectionsCard`; Remove plan on Payments; Settings toggle |
| Public UI | `InvoicePayButton` — with a plan, primary charges **next installment due**; secondary pays remaining balance; half / split 2–3 (policy-gated) |
| AI | `POST /api/invoices/[id]/email-draft` tone `collections` (plan-aware copy) |

---

### 10. Simple reports

**Status:** Done (v2)

`/analytics` with Resend-style date range picker, period-over-period deltas, collection rate, collected vs invoiced chart, project expenses → net, outstanding aging with invoice drill-down, pipelines, top clients, and CSV export.

---

### 11. Team members

**Status:** Done

App-native invites, roles (Owner / Admin / Member / Viewer), company switcher.

- **Viewer** — read-only access to invoices, estimates, and clients (no create/edit/send/delete).
- **Member** — can create, edit, send documents and record payments; cannot delete invoices, estimates, or clients (or reverse payments).
- **Admin / Owner** — full document access including deletes; team and company settings as before.

---

### 12. Tax rates & multi-currency

**Status:** Done (v2 hardening)

Company tax-rates library, multi-tax (additive or compound), tax-inclusive documents, per-line taxable, historical + live exchange rates (ECB then market), rate date/source persistence, lock-on-send, PDF FX line, payment home-currency snapshots, document FX → home-currency totals for analytics/dashboard.

| Piece | Location |
|-------|----------|
| Schema | `Company` FX prefs (`fxPreferredSource`, `fxStaleDays`, `fxShowOnPdf`, `fxLockOnSend`, `fxAutoFetch`); doc `exchangeRate`, `exchangeRateDate`, `exchangeRateSource`, `exchangeRateLocked`, `homeCurrencyTotal`; payment `exchangeRate`, `homeCurrencyAmount` |
| Math | `lib/calculator.ts`, `lib/document-totals.ts`, `lib/home-currency.ts`, `lib/exchange-rates.ts` |
| Settings | `/settings/tax` (Tax & currency), `GET/PATCH /api/company/tax-rates`, `GET/PATCH /api/company/fx-settings` |
| Creators | `DocumentTaxPanel` on invoice / estimate / recurring (auto-fetch, lock, stale warn) |
| PDF | Exchange rate row in `invoice-templates/render.ts` when enabled |
| Reporting | Analytics + dashboard + client financial profile prefer payment/home snapshots |

---

### 12b. Pro consolidation (SMB ops)

**Status:** Done

Harden Pro “get paid” and daily ops without Enterprise scope:

| Item | Status | Notes |
|------|--------|-------|
| Email / recurring / Get paid reliability | Done | Reply-To company email; FAILED reminder retry; auto-send failure notification; skip next; tighter Get paid CTAs + Pro-gate plans/chase |
| Clients CSV import | Done | `POST /api/clients/import` (max 500, skip duplicate emails); Import next to Export on Clients |
| Light invoice bulk | Done | List multi-select → Send / Remind / Download PDFs (max 25) |
| Server-side invoice list + pay-from-list | Done | `GET /api/invoices` paginated search; list **Record payment** |
| Pro positioning / upgrade UX | Done | Catalog promise + upgrade card + gate/toast copy aligned to “chases payment” |

---

### 13. Enterprise plan (package outline)

**Status:** Planned (sales-led tier — build features later; marketing/catalog stub OK sooner)

Competitors **do** ship a top “Select / Corporate / Enterprise / Advanced” tier: self-serve mid plans, then **contact sales** for SSO, API, ERP sync, approvals, and SLA. Invoice Desk should mirror that pattern above Pro ($12/mo), not raise Pro to cover enterprise needs.

#### Competitor pricing (approx., public list — verify before quoting)

| Product | Mid / growth plans | Top / Enterprise pattern | Notes |
|---------|-------------------|---------------------------|--------|
| **FreshBooks** | Lite ~$23 · Plus ~$43 · Premium ~$70/mo | **Select — quote only** | Extra seats ~$11/user; Select = dedicated support, migration, preferred rates |
| **BILL** | Essentials ~$49 · Team ~$65 · Corporate ~$89 **per user**/mo | **Enterprise — custom** | Accounting sync / approvals climb with tier; ERP + SSO on Enterprise |
| **QuickBooks Online** | Simple Start → Plus (~$38–$115/mo range) | **Advanced ~$200–275/mo** (up to ~25 users) | Full accounting suite, not invoicing-only |
| **Xero** | Early → Growing → Established (~$25–$90/mo) | Flat org pricing, unlimited users | Established adds multi-currency / richer ops |

**Takeaway:** Mid-market finance tools charge **~$50–90/user** or **~$90–275/org** before custom Enterprise. A **$12 Pro** stays the PLG wedge; Enterprise is a different buyer (IT + finance), so price and sell separately.

#### Invoice Desk — proposed Enterprise package

Everything in **Pro**, plus:

| Area | Capabilities |
|------|----------------|
| **Operations** | Bulk invoice actions (send, remind, void, mark paid, PDF zip); approval workflow (draft → approve → send); bulk payment apply / reconciliation aids; bulk import (clients, history) |
| **Systems** | Public API + API keys; outbound webhooks; accounting sync (QuickBooks + Xero first; NetSuite later); server-side list/search + background jobs (required infrastructure) |
| **Security & admin** | SSO (SAML / OIDC); SCIM later; finer roles/permissions; longer audit retention + export guarantees; custom sending domain |
| **Support** | SLA (e.g. 99.9%); dedicated onboarding / CSM; named priority support |

**Go-to-market:** Plans page shows Enterprise as **Contact sales** (no self-serve Checkout until 2–3 Enterprise features ship). Annual contracts preferred.

#### Invoice Desk — proposed pricing

| Band | When | Guide price |
|------|------|-------------|
| **List / starting at** | Marketing card | **From $199/mo** (annual ~$2,000–2,400/yr) |
| **Standard Enterprise** | SSO + API + bulk ops, small finance team | **$199–299/mo** |
| **Growth Enterprise** | + accounting sync, webhooks, approvals, SLA | **$499–999/mo** |
| **High volume / custom** | 100–1000+ invoices/day, multi-entity, dedicated success | **$1,500–5,000+/mo** |
| **Optional seat add-on** | After SSO | **+$15–25/seat/mo** above an included pack (e.g. 10 seats) |

**Do not** sell Enterprise primarily as “more invoices” (Pro is already unlimited). Sell **control, integrations, and throughput**. Prefer metering seats / API / entities over punishing invoice count.

**Positioning**
- **Pro** — bill and get paid without limits.
- **Enterprise** — run invoicing as a company system (bulk, integrations, SSO, API, SLA).

#### Implementation notes (later)

- Extend `PlanId` with `ENTERPRISE` in `plans-catalog` / entitlements when gating ships.
- Keep Free + Pro Checkout; Enterprise via sales → manual Stripe / contract or Salesforce-style flow.
- Feature flags per capability (SSO, API, QB sync) so early Enterprise customers can unlock incrementally.

---

## Dev notes

- After pulling schema changes, run `npm run db:generate` then push migrations:
  `cd packages/db && npx dotenv -e ../../.env -- prisma db push --accept-data-loss`
- Set `NEXT_PUBLIC_APP_URL` (or `APP_URL`) in production so share links use the correct domain.
- Production boot (`instrumentation.ts`) requires `CRON_SECRET`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `QR_UNLOCK_SECRET`, and a non-placeholder `AI_DOCS_SERVICE_SECRET`.
