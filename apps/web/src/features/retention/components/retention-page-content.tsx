"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDownIcon, Loader2Icon, MegaphoneIcon, SendIcon } from "lucide-react";
import { toast } from "sonner";
import { EmptyState, PageHeader, pageHeaderActionClass } from "@/components/app-shell/page-header";
import { ProFeatureGate } from "@/components/billing/pro-feature-gate";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { throwIfApiError, toastApiError } from "@/lib/billing/plan-api-error";
import type { RetentionSegment } from "@easy-invoice/db";
import {
  isRetentionFollowUpPending,
  RETENTION_FOLLOW_UP_DAYS,
} from "@/lib/retention/follow-up";
import type { SerializedRetentionCampaign } from "@/lib/retention/service";
import { formatDate, formatDateTime } from "@/lib/invoices";
import { cn } from "@/lib/utils";

const SEND_STATUS_LABEL: Record<SerializedRetentionCampaign["sends"][number]["status"], string> = {
  QUEUED: "Queued",
  SENDING: "Sending",
  SENT: "Sent",
  FAILED: "Failed",
  SKIPPED: "Skipped",
};

function sendStatusVariant(
  status: SerializedRetentionCampaign["sends"][number]["status"],
): "success" | "destructive" | "outline" {
  if (status === "SENT") return "success";
  if (status === "FAILED") return "destructive";
  return "outline";
}

function campaignStatusLabel(campaign: SerializedRetentionCampaign): string {
  if (campaign.status === "SENDING") return "Sending";
  if (campaign.sentCount > 0 && campaign.failedCount > 0) return "Partial";
  if (campaign.status === "SENT" && campaign.sentCount === 0 && campaign.failedCount === 0) {
    return "Skipped";
  }
  if (campaign.status === "SENT") return "Sent";
  if (campaign.status === "FAILED") return "Failed";
  return "Draft";
}

function campaignStatusVariant(
  campaign: SerializedRetentionCampaign,
): "success" | "destructive" | "warning" | "outline" {
  if (campaign.status === "SENDING") return "outline";
  if (campaign.sentCount > 0 && campaign.failedCount > 0) return "warning";
  if (campaign.status === "SENT" && campaign.sentCount === 0 && campaign.failedCount === 0) {
    return "outline";
  }
  if (campaign.status === "SENT") return "success";
  if (campaign.status === "FAILED") return "destructive";
  return "outline";
}

type SegmentOption = {
  id: RetentionSegment;
  label: string;
  description: string;
  count: number;
};

type RetentionPageContentProps = {
  canWrite: boolean;
  isPro: boolean;
  maxRecipients: number;
  companyName: string;
  segments: SegmentOption[];
  initialCampaigns: SerializedRetentionCampaign[];
};

export function RetentionPageContent({
  canWrite,
  isPro,
  maxRecipients,
  companyName,
  segments,
  initialCampaigns,
}: RetentionPageContentProps) {
  const [segment, setSegment] = useState<RetentionSegment>(
    segments.find((s) => s.count > 0)?.id ?? "PAID_CLIENTS",
  );
  const [subject, setSubject] = useState(`A note from ${companyName}`);
  const [message, setMessage] = useState(
    "Hi {{name}},\n\nIt's been a while since we worked together. Reply if you need anything from {{company}}.",
  );
  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpDays, setFollowUpDays] = useState<(typeof RETENTION_FOLLOW_UP_DAYS)[number]>(14);
  const [followUpSubject, setFollowUpSubject] = useState(`Following up from ${companyName}`);
  const [followUpMessage, setFollowUpMessage] = useState(
    "Hi {{name}},\n\nJust checking in again from {{company}}. Reply if you need anything.",
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [campaigns, setCampaigns] = useState(initialCampaigns);
  const [openCampaignId, setOpenCampaignId] = useState<string | null>(null);
  const [loadingCampaignId, setLoadingCampaignId] = useState<string | null>(null);
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [cancelFollowUpId, setCancelFollowUpId] = useState<string | null>(null);
  const [cancellingFollowUp, setCancellingFollowUp] = useState(false);
  const finishedToast = useRef(new Set<string>());
  const sendingKey = campaigns
    .flatMap((campaign) => {
      const keys: string[] = [];
      if (campaign.status === "SENDING") keys.push(`${campaign.id}:send`);
      if (campaign.followUp?.status === "SENDING") keys.push(`${campaign.id}:followUp`);
      return keys;
    })
    .join(",");

  useEffect(() => {
    if (!sendingKey) return;
    let cancelled = false;

    async function refresh() {
      const watched = new Set(sendingKey.split(",").filter(Boolean));
      const ids = [...new Set([...watched].map((key) => key.split(":")[0]).filter(Boolean))];
      const updates = await Promise.all(
        ids.map(async (id) => {
          try {
            const response = await fetch(`/api/retention/campaigns/${id}`);
            if (!response.ok) return null;
            const data = await response.json();
            return data.campaign as SerializedRetentionCampaign;
          } catch {
            return null;
          }
        }),
      );
      if (cancelled) return;

      setCampaigns((prev) =>
        prev.map((row) => updates.find((item) => item?.id === row.id) ?? row),
      );

      for (const updated of updates) {
        if (!updated) continue;
        if (watched.has(`${updated.id}:send`) && updated.status !== "SENDING") {
          const key = `${updated.id}:send`;
          if (!finishedToast.current.has(key)) {
            finishedToast.current.add(key);
            const delivered =
              updated.sentCount > 0
                ? `${updated.sentCount} delivered${updated.failedCount ? `, ${updated.failedCount} failed` : ""}.`
                : "No messages were delivered.";
            if (updated.status === "FAILED") toast.error("Outreach failed", { description: delivered });
            else toast.success("Outreach sent", { description: delivered });
          }
        }
        if (
          watched.has(`${updated.id}:followUp`) &&
          updated.followUp &&
          updated.followUp.status !== "SENDING"
        ) {
          const key = `${updated.id}:followUp`;
          if (!finishedToast.current.has(key)) {
            finishedToast.current.add(key);
            const sent = updated.followUp.sentCount;
            const failed = updated.followUp.failedCount;
            if (sent === 0 && failed === 0) {
              toast.success("No follow-up needed", {
                description: "Everyone had a newer invoice, opted out, or was archived.",
              });
            } else if (failed > 0 && sent === 0) {
              toast.error("Follow-up failed", {
                description: `${failed} failed.`,
              });
            } else {
              toast.success("Follow-up sent", {
                description: `${sent} delivered${failed ? `, ${failed} failed` : ""}.`,
              });
            }
          }
        }
      }
    }

    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sendingKey]);

  const selected = useMemo(
    () => segments.find((s) => s.id === segment) ?? segments[0],
    [segment, segments],
  );
  const overCap = (selected?.count ?? 0) > maxRecipients;
  const audienceCount = selected?.count ?? 0;
  const sendBlockReason =
    !isPro || !canWrite
      ? null
      : audienceCount === 0
        ? "No one in this segment has an email and marketing opt-in."
        : overCap
          ? `This segment has ${audienceCount} people. Each send is limited to ${maxRecipients}.`
          : followUpEnabled &&
              (followUpSubject.trim().length === 0 || followUpMessage.trim().length === 0)
            ? "Write a subject and message for the follow-up."
            : null;
  const canSend =
    canWrite &&
    isPro &&
    !overCap &&
    audienceCount > 0 &&
    subject.trim().length > 0 &&
    message.trim().length > 0 &&
    (!followUpEnabled ||
      (followUpSubject.trim().length > 0 && followUpMessage.trim().length > 0));

  async function toggleRecipients(campaign: SerializedRetentionCampaign) {
    if (openCampaignId === campaign.id) {
      setOpenCampaignId(null);
      return;
    }

    setOpenCampaignId(campaign.id);
    setRecipientError(null);
    if (campaign.recipientsLoaded || loadingCampaignId === campaign.id) return;

    setLoadingCampaignId(campaign.id);
    try {
      const response = await fetch(`/api/retention/campaigns/${campaign.id}`);
      const data = await response.json();
      throwIfApiError(response, data, "Could not load recipients");
      const loaded = data.campaign as SerializedRetentionCampaign;
      setCampaigns((prev) => prev.map((row) => (row.id === loaded.id ? loaded : row)));
    } catch (error) {
      setRecipientError(error instanceof Error ? error.message : "Could not load recipients");
    } finally {
      setLoadingCampaignId(null);
    }
  }

  async function handleCancelFollowUp() {
    const id = cancelFollowUpId;
    if (!id) return;
    setCancellingFollowUp(true);
    try {
      const response = await fetch(`/api/retention/campaigns/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cancelFollowUp: true }),
      });
      const data = await response.json();
      throwIfApiError(response, data, "Could not cancel follow-up");
      const updated = data.campaign as SerializedRetentionCampaign;
      setCampaigns((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setCancelFollowUpId(null);
      toast.success("Follow-up cancelled");
    } catch (error) {
      toastApiError(error, "Could not cancel follow-up");
    } finally {
      setCancellingFollowUp(false);
    }
  }

  async function handleSend() {
    if (!canSend) return;
    setSending(true);
    try {
      const response = await fetch("/api/retention/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          segment,
          subject: subject.trim(),
          message: message.trim(),
          ...(followUpEnabled
            ? {
                followUpAfterDays: followUpDays,
                followUpSubject: followUpSubject.trim(),
                followUpMessage: followUpMessage.trim(),
              }
            : {}),
        }),
      });
      const data = await response.json();
      throwIfApiError(response, data, "Could not send outreach");

      const count = data.campaign.recipientCount as number;
      toast.success("Sending outreach", {
        description: `Sending to ${count} ${count === 1 ? "client" : "clients"}.`,
      });
      setConfirmOpen(false);
      setCampaigns((prev) => [data.campaign, ...prev]);
    } catch (error) {
      toastApiError(error, "Could not send outreach");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        className="mb-0"
        title="Retention"
        description="Win-back notes for clients you already serve — not cold marketing blasts."
        actions={
          !canWrite || isPro ? undefined : (
            <Button className={pageHeaderActionClass} render={<Link href="/settings/billing/plans" />}>
              Upgrade to Pro
            </Button>
          )
        }
      />

      {!isPro && canWrite ? (
        <ProFeatureGate
          variant="banner"
          title="Retention email is on Pro"
          description="Send a short note to clients you already work with. Free plans can still email invoices and estimates one at a time."
        />
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <Card className="order-2 lg:order-1">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <MegaphoneIcon className="size-4 text-muted-foreground" />
              Compose outreach
            </CardTitle>
            <CardDescription>
              Only clients with email and marketing opt-in are included. Use{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{name}}"}</code> and{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">{"{{company}}"}</code> for
              personalization.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="retention-subject">Subject</Label>
              <Input
                id="retention-subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                maxLength={200}
                disabled={!canWrite}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="retention-message">Message</Label>
              <Textarea
                id="retention-message"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                rows={8}
                maxLength={4000}
                disabled={!canWrite}
              />
            </div>

            <div className="space-y-3 rounded-lg border border-border px-3 py-3">
              <div className="flex items-start gap-3">
                <Checkbox
                  id="retention-follow-up"
                  checked={followUpEnabled}
                  onCheckedChange={(checked) => setFollowUpEnabled(checked === true)}
                  disabled={!canWrite}
                  className="mt-0.5"
                />
                <div className="space-y-1">
                  <Label htmlFor="retention-follow-up">Send one follow-up</Label>
                  <p className="text-xs text-muted-foreground">
                    One more note if they still have no new invoice. People who opt out are skipped.
                  </p>
                </div>
              </div>
              {followUpEnabled ? (
                <div className="space-y-3 pl-7">
                  <div className="space-y-2">
                    <Label>Wait</Label>
                    <Select
                      value={String(followUpDays)}
                      onValueChange={(value) => {
                        const days = Number(value);
                        if (
                          days === 7 ||
                          days === 14 ||
                          days === 30 ||
                          days === 60
                        ) {
                          setFollowUpDays(days);
                        }
                      }}
                      items={RETENTION_FOLLOW_UP_DAYS.map((days) => ({
                        value: String(days),
                        label: `${days} days`,
                      }))}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {RETENTION_FOLLOW_UP_DAYS.map((days) => (
                          <SelectItem key={days} value={String(days)}>
                            {days} days
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="retention-follow-up-subject">Follow-up subject</Label>
                    <Input
                      id="retention-follow-up-subject"
                      value={followUpSubject}
                      onChange={(e) => setFollowUpSubject(e.target.value)}
                      maxLength={200}
                      disabled={!canWrite}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="retention-follow-up-message">Follow-up message</Label>
                    <Textarea
                      id="retention-follow-up-message"
                      value={followUpMessage}
                      onChange={(e) => setFollowUpMessage(e.target.value)}
                      rows={5}
                      maxLength={4000}
                      disabled={!canWrite}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => setConfirmOpen(true)}
                disabled={!canSend || sending}
              >
                {sending ? (
                  <Loader2Icon className="size-4 animate-spin" />
                ) : (
                  <SendIcon className="size-4" />
                )}
                {sending ? "Sending…" : "Send outreach"}
              </Button>
              {sendBlockReason ? (
                <p className="text-xs text-muted-foreground">{sendBlockReason}</p>
              ) : null}
              {isPro && !canWrite ? (
                <p className="text-xs text-muted-foreground">
                  You have view-only access, so you can&apos;t send outreach.
                </p>
              ) : null}
            </div>
          </CardContent>
        </Card>

        <Card className="order-1 lg:order-2">
          <CardHeader>
            <CardTitle className="text-base">Segments</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {segments.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSegment(s.id)}
                aria-pressed={segment === s.id}
                className={cn(
                  "flex w-full items-start justify-between gap-3 rounded-lg border px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  segment === s.id ? "border-primary bg-primary/5" : "hover:bg-muted/40",
                )}
              >
                <div>
                  <p className="text-sm font-medium">{s.label}</p>
                  <p className="text-xs text-muted-foreground">{s.description}</p>
                </div>
                <Badge variant="secondary">{s.count}</Badge>
              </button>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Send history</CardTitle>
          <CardDescription>Recent notes. Select a row to see who received it.</CardDescription>
        </CardHeader>
        <CardContent>
          {campaigns.length === 0 ? (
            <EmptyState
              title="No outreach yet"
              description="Pick a segment, write a short note, and send your first win-back message."
            />
          ) : (
            <Table stickyColumns={0}>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <span className="sr-only">Recipients</span>
                  </TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>Segment</TableHead>
                  <TableHead>Subject</TableHead>
                  <TableHead className="text-right">Sent</TableHead>
                  <TableHead className="text-right">Failed</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-28 text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {campaigns.map((campaign) => {
                  const open = openCampaignId === campaign.id;
                  const loading = loadingCampaignId === campaign.id;
                  const canCancelFollowUp = canWrite && isRetentionFollowUpPending(campaign);
                  return (
                    <Fragment key={campaign.id}>
                      <TableRow
                        className="cursor-pointer"
                        onClick={() => void toggleRecipients(campaign)}
                      >
                        <TableCell>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-expanded={open}
                            aria-label={open ? "Hide recipients" : "Show recipients"}
                            onClick={(event) => {
                              event.stopPropagation();
                              void toggleRecipients(campaign);
                            }}
                          >
                            {loading ? (
                              <Loader2Icon className="size-4 animate-spin" />
                            ) : (
                              <ChevronDownIcon
                                className={cn("size-4 transition-transform", open && "rotate-180")}
                              />
                            )}
                          </Button>
                        </TableCell>
                        <TableCell>
                          {campaign.sentAt ? formatDateTime(campaign.sentAt) : "—"}
                        </TableCell>
                        <TableCell>
                          {segments.find((s) => s.id === campaign.segment)?.label ?? campaign.segment}
                        </TableCell>
                        <TableCell className="max-w-[16rem] font-medium" title={campaign.subject}>
                          <p className="truncate">{campaign.subject}</p>
                          <FollowUpNote campaign={campaign} />
                        </TableCell>
                        <TableCell className="text-right">{campaign.sentCount}</TableCell>
                        <TableCell className="text-right">{campaign.failedCount}</TableCell>
                        <TableCell>
                          <Badge variant={campaignStatusVariant(campaign)}>
                            {campaignStatusLabel(campaign)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          {canCancelFollowUp ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={(event) => {
                                event.stopPropagation();
                                setCancelFollowUpId(campaign.id);
                              }}
                            >
                              Cancel follow-up
                            </Button>
                          ) : null}
                        </TableCell>
                      </TableRow>
                      {open ? (
                        <TableRow>
                          <TableCell colSpan={8} className="bg-muted/30">
                            <div className="space-y-3">
                              <RecipientLog
                                loading={loading && !campaign.recipientsLoaded}
                                error={campaign.recipientsLoaded ? null : recipientError}
                                sends={campaign.sends}
                              />
                              {campaign.followUp?.sends ? (
                                <div className="space-y-2">
                                  <p className="px-2 text-xs font-medium text-muted-foreground">
                                    Follow-up
                                  </p>
                                  <RecipientLog
                                    loading={false}
                                    error={null}
                                    sends={campaign.followUp.sends}
                                  />
                                </div>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={confirmOpen} onOpenChange={(open) => !sending && setConfirmOpen(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send this note?</AlertDialogTitle>
            <AlertDialogDescription>
              This emails {audienceCount}{" "}
              {audienceCount === 1 ? "client" : "clients"} in {selected?.label ?? "this segment"}.
              Each person can unsubscribe. Invoice and payment emails are separate.
              {followUpEnabled
                ? ` One follow-up goes out ${followUpDays} days later if they have no new invoice.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={sending || !canSend} onClick={() => void handleSend()}>
              {sending ? "Sending…" : `Send to ${audienceCount}`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={cancelFollowUpId !== null}
        onOpenChange={(open) => {
          if (!open && !cancellingFollowUp) setCancelFollowUpId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel scheduled follow-up?</AlertDialogTitle>
            <AlertDialogDescription>
              The first note stays sent. The later follow-up will not go out. You can&apos;t undo
              this for this send.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancellingFollowUp}>Keep follow-up</AlertDialogCancel>
            <AlertDialogAction
              disabled={cancellingFollowUp}
              onClick={(event) => {
                event.preventDefault();
                void handleCancelFollowUp();
              }}
            >
              {cancellingFollowUp ? "Cancelling…" : "Cancel follow-up"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function FollowUpNote({ campaign }: { campaign: SerializedRetentionCampaign }) {
  if (campaign.followUpAfterDays == null) return null;

  let text = `Follow-up ${campaign.followUpAfterDays} days after this send, if there is no new invoice.`;
  const followUp = campaign.followUp;
  if (followUp) {
    if (followUp.status === "SENDING") text = "Follow-up sending";
    else if (followUp.sentCount > 0 && followUp.failedCount > 0) {
      text = `Follow-up partial · ${followUp.sentCount} sent, ${followUp.failedCount} failed`;
    } else if (followUp.failedCount > 0) text = "Follow-up failed";
    else if (followUp.sentCount > 0) text = `Follow-up sent to ${followUp.sentCount}`;
    else text = "No follow-up needed";
  } else if (campaign.status === "FAILED") {
    text = "Follow-up did not send because the first note failed.";
  } else if (campaign.followUpCancelledAt) {
    text = "Follow-up cancelled";
  } else if (campaign.followUpResolvedAt) {
    text = "No follow-up needed";
  } else if (campaign.sentAt && campaign.status === "SENT") {
    const due = new Date(
      new Date(campaign.sentAt).getTime() + campaign.followUpAfterDays * 24 * 60 * 60 * 1000,
    );
    text =
      due.getTime() <= Date.now()
        ? "Follow-up pending"
        : `Follow-up ${formatDate(due)} if there is no new invoice`;
  }

  return <p className="truncate text-xs font-normal text-muted-foreground">{text}</p>;
}

function RecipientLog({
  loading,
  error,
  sends,
}: {
  loading: boolean;
  error: string | null;
  sends: SerializedRetentionCampaign["sends"];
}) {
  if (loading) {
    return (
      <p className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
        <Loader2Icon className="size-4 animate-spin" />
        Loading recipients…
      </p>
    );
  }

  if (error) {
    return <p className="px-2 py-3 text-sm text-destructive">{error}</p>;
  }

  if (sends.length === 0) {
    return (
      <p className="px-2 py-3 text-sm text-muted-foreground">No recipients recorded for this send.</p>
    );
  }

  return (
    <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border bg-card">
      {sends.map((send) => (
        <li key={send.id} className="flex items-start justify-between gap-3 px-3 py-2">
          <div className="min-w-0">
            <Link href={`/clients/${send.client.id}`} className="text-sm font-medium hover:underline">
              {send.client.name}
            </Link>
            <p className="truncate text-xs text-muted-foreground">{send.email}</p>
            {send.error ? (
              <p
                className={cn(
                  "mt-1 text-xs",
                  send.status === "FAILED" ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {send.error}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge variant={sendStatusVariant(send.status)}>{SEND_STATUS_LABEL[send.status]}</Badge>
            {send.status === "QUEUED" || send.status === "SENDING" ? null : (
              <span className="text-xs text-muted-foreground">{formatDateTime(send.sentAt)}</span>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
