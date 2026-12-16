"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon, SquareIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/forms/searchable-select";
import { Switch } from "@/components/ui/switch";
import { useTimeTimer } from "@/features/time/components/time-timer-provider";
import { RecentDescriptionsField } from "@/features/time/components/recent-descriptions-field";
import type { ClientListItem } from "@/lib/clients";
import { formatElapsedClock } from "@/lib/time-tracking/format";

type ProjectOption = {
  id: string;
  name: string;
  clientId: string | null;
};

type ActiveTimerDrawerProps = {
  clients: ClientListItem[];
  projects?: ProjectOption[];
  recentDescriptions?: string[];
  onClientsChange?: () => Promise<void> | void;
};

const SNAP_POINTS = [0.5, 1] as const;

export function ActiveTimerDrawer({
  clients,
  projects = [],
  recentDescriptions = [],
  onClientsChange,
}: ActiveTimerDrawerProps) {
  const {
    timer,
    activeDrawerOpen,
    setActiveDrawerOpen,
    elapsedSeconds,
    isBusy,
    stopTimer,
    discardTimer,
    updateTimer,
  } = useTimeTimer();

  const [snap, setSnap] = useState<number | string>(SNAP_POINTS[0]);
  const [description, setDescription] = useState("");
  const [clientId, setClientId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [addNewClient, setAddNewClient] = useState(false);
  const [newClientName, setNewClientName] = useState("");
  const [hourlyRate, setHourlyRate] = useState("");
  const [billable, setBillable] = useState(true);
  // Popups (combobox) must portal inside the drawer so Vaul's Radix focus trap
  // treats them as part of the drawer; portaling to document.body closes them.
  const [popupContainer, setPopupContainer] = useState<HTMLElement | null>(null);
  const [pendingAction, setPendingAction] = useState<
    "stop" | "discard" | "save" | null
  >(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!timer) return;
    setDescription(timer.description);
    setClientId(timer.clientId ?? "");
    setProjectId(timer.projectId ?? "");
    setAddNewClient(false);
    setNewClientName("");
    setHourlyRate(String(timer.hourlyRate));
    setBillable(timer.billable);
  }, [timer]);

  // Open halfway each time the drawer is toggled open (e.g. "View timer").
  useEffect(() => {
    if (activeDrawerOpen && !wasOpenRef.current) {
      setSnap(SNAP_POINTS[0]);
    }
    wasOpenRef.current = activeDrawerOpen;
  }, [activeDrawerOpen]);

  const elapsedLabel = formatElapsedClock(elapsedSeconds);

  const clientOptions = useMemo(
    () => clients.map((client) => ({ value: client.id, label: client.name })),
    [clients],
  );

  const projectOptions = useMemo(
    () => [
      { value: "__none__", label: "No project" },
      ...projects
        .filter((project) => !clientId || !project.clientId || project.clientId === clientId)
        .map((project) => ({ value: project.id, label: project.name })),
    ],
    [projects, clientId],
  );

  if (!timer) return null;

  function handleClientChange(value: string | null) {
    const nextClientId = value ?? "";
    setClientId(nextClientId);
    if (projectId) {
      const selected = projects.find((project) => project.id === projectId);
      if (selected?.clientId && selected.clientId !== nextClientId) {
        setProjectId("");
      }
    }
  }

  function handleProjectChange(value: string | null) {
    const nextProjectId = value === "__none__" || !value ? "" : value;
    setProjectId(nextProjectId);
    if (!nextProjectId) return;
    const selected = projects.find((project) => project.id === nextProjectId);
    if (selected?.clientId && selected.clientId !== clientId) {
      setClientId(selected.clientId);
    }
  }

  async function handleStop() {
    setPendingAction("stop");
    try {
      await stopTimer();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not stop timer");
    } finally {
      setPendingAction(null);
    }
  }

  async function handleDiscard() {
    setPendingAction("discard");
    try {
      await discardTimer();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not discard timer");
    } finally {
      setPendingAction(null);
    }
  }

  async function handleSaveDetails() {
    if (!description.trim()) {
      toast.error("Add a description for this timer");
      return;
    }
    if (addNewClient && !newClientName.trim()) {
      toast.error("Enter a client name");
      return;
    }

    const rateText = hourlyRate.trim();
    const parsedRate = rateText ? Number(rateText) : undefined;
    if (parsedRate != null && (!Number.isFinite(parsedRate) || parsedRate < 0)) {
      toast.error("Enter a valid hourly rate");
      return;
    }

    setPendingAction("save");
    try {
      let resolvedClientId = clientId || null;

      if (addNewClient) {
        const clientResponse = await fetch("/api/clients", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: newClientName.trim(), country: "US" }),
        });
        const clientBody = await clientResponse.json();
        if (!clientResponse.ok) throw new Error(clientBody.error ?? "Failed to create client");
        resolvedClientId = clientBody.client.id;
        await onClientsChange?.();
      }

      await updateTimer({
        description: description.trim(),
        clientId: resolvedClientId,
        projectId: addNewClient ? null : projectId || null,
        ...(parsedRate != null ? { hourlyRate: parsedRate } : {}),
        billable,
      });
      setAddNewClient(false);
      setNewClientName("");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update timer");
    } finally {
      setPendingAction(null);
    }
  }

  const projectLabel =
    projects.find((project) => project.id === (projectId || timer.projectId))?.name ??
    timer.projectName;

  return (
    <Drawer
      open={activeDrawerOpen}
      onOpenChange={setActiveDrawerOpen}
      snapPoints={[...SNAP_POINTS]}
      activeSnapPoint={snap}
      setActiveSnapPoint={(value) => setSnap(value ?? SNAP_POINTS[0])}
      dismissible
    >
      <DrawerContent className="max-h-[92vh] overflow-hidden">
        <div ref={setPopupContainer} className="shrink-0" />
        <div className="no-scrollbar mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col overflow-y-auto px-4 pb-8">
          <DrawerHeader className="items-center pb-0 text-center">
            <DrawerTitle className="flex items-center justify-center gap-2 text-xs font-medium uppercase tracking-[0.14em] text-primary">
              <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary" />
              Timer running
            </DrawerTitle>
            <DrawerDescription className="sr-only">
              Track time as you work, then stop to log it.
            </DrawerDescription>
          </DrawerHeader>

          <div className="flex flex-col items-center gap-1 py-6">
            <p className="font-mono text-6xl font-semibold tabular-nums tracking-tight text-foreground sm:text-7xl">
              {elapsedLabel}
            </p>
            <p className="mt-3 max-w-md truncate text-center text-base font-medium">
              {timer.description}
            </p>
            <p className="text-sm text-muted-foreground">
              {[timer.clientName ?? "No client", projectLabel].filter(Boolean).join(" · ")}
            </p>
          </div>

          <div className="mx-auto flex w-full max-w-sm flex-col gap-2">
            <Button
              size="lg"
              className="w-full"
              onClick={() => void handleStop()}
              disabled={isBusy}
            >
              {pendingAction === "stop" ? (
                <>
                  <Loader2Icon className="animate-spin" />
                  Stopping...
                </>
              ) : (
                <>
                  <SquareIcon className="size-4 fill-current" />
                  Stop &amp; log time
                </>
              )}
            </Button>
            <Button
              variant="ghost"
              className="w-full text-destructive hover:text-destructive"
              onClick={() => void handleDiscard()}
              disabled={isBusy}
            >
              {pendingAction === "discard" ? (
                <>
                  <Loader2Icon className="animate-spin" />
                  Discarding...
                </>
              ) : (
                <>
                  <Trash2Icon className="size-4" />
                  Discard
                </>
              )}
            </Button>
          </div>

          <div className="mx-auto mt-8 w-full max-w-md space-y-4 border-t pt-6">
            <p className="text-sm font-medium text-muted-foreground">Timer details</p>

            <div className="space-y-3">
              {clients.length > 0 && !addNewClient && (
                <SearchableSelect
                  id="active-timer-client"
                  label="Client"
                  value={clientId}
                  options={clientOptions}
                  onChange={handleClientChange}
                  placeholder="Select client (optional)"
                  container={popupContainer}
                />
              )}
              {addNewClient ? (
                <div className="space-y-2">
                  <Label htmlFor="active-timer-new-client-name">New client name</Label>
                  <Input
                    id="active-timer-new-client-name"
                    value={newClientName}
                    onChange={(event) => setNewClientName(event.target.value)}
                    placeholder="Client or company name"
                    autoFocus
                  />
                </div>
              ) : null}
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-sm"
                onClick={() => setAddNewClient((value) => !value)}
              >
                {addNewClient ? "Pick an existing client instead" : "+ Add new client"}
              </Button>
              {billable && !clientId && !addNewClient && (
                <p className="text-xs text-muted-foreground">
                  Add a client to invoice this time in one click later.
                </p>
              )}
            </div>

            {projects.length > 0 && !addNewClient ? (
              <SearchableSelect
                id="active-timer-project"
                label="Project"
                value={projectId || "__none__"}
                options={projectOptions}
                onChange={handleProjectChange}
                placeholder="Optional project"
                container={popupContainer}
              />
            ) : null}

            <div className="space-y-2">
              <Label htmlFor="active-timer-description">Description</Label>
              <Input
                id="active-timer-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <RecentDescriptionsField
                descriptions={recentDescriptions}
                onSelect={setDescription}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="active-timer-rate">Hourly rate</Label>
              <Input
                id="active-timer-rate"
                type="number"
                min={0}
                step={0.01}
                value={hourlyRate}
                onChange={(event) => setHourlyRate(event.target.value)}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <div>
                <Label htmlFor="active-timer-billable">Billable</Label>
                <p className="text-xs text-muted-foreground">
                  Only billable time can be invoiced.
                </p>
              </div>
              <Switch
                id="active-timer-billable"
                checked={billable}
                onCheckedChange={(checked) => setBillable(checked === true)}
              />
            </div>

            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => void handleSaveDetails()}
              disabled={isBusy || !description.trim()}
            >
              {pendingAction === "save" ? (
                <>
                  <Loader2Icon className="animate-spin" />
                  Saving...
                </>
              ) : (
                "Save details"
              )}
            </Button>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
