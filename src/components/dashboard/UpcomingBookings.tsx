"use client";

import { LoadingContent } from "@/src/components/ui/PageLoading";

import { Calendar, Info, Video } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { Button } from "@/src/components/ui/button";
import { EmailReminderNotice } from "@/src/components/booking/EmailReminderNotice";
import { ConfirmDialog } from "@/src/components/ui/ConfirmDialog";
import { InlineNotice } from "@/src/components/ui/InlineNotice";
import { cancelBooking, listMyBookings, type HostBooking } from "@/src/services/api/bookings";
import { cn } from "@/src/lib/utils";

interface Props {
    refreshKey?: number;
}

const MAX_VISIBLE = 5;

export function UpcomingBookings({ refreshKey }: Props) {
    const [bookings, setBookings] = useState<HostBooking[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [cancelTarget, setCancelTarget] = useState<HostBooking | null>(null);
    const [cancelPending, setCancelPending] = useState(false);
    const [cancelError, setCancelError] = useState<string | null>(null);
    const [cancelReason, setCancelReason] = useState("");
    const [nowMs, setNowMs] = useState(Date.now);
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        const id = setInterval(() => setNowMs(Date.now()), 30_000);
        return () => clearInterval(id);
    }, []);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        listMyBookings()
            .then((list) => {
                if (!cancelled) setBookings(list);
            })
            .catch((e: unknown) => {
                if (cancelled) return;
                setError(e instanceof Error ? e.message : "Could not load bookings");
            })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [refreshKey]);

    if (loading) {
        return <LoadingContent label="Getting your upcoming sessions…" />;
    }
    if (error) {
        return <p className="text-sm text-[hsl(var(--destructive))]">{error}</p>;
    }

    const upcoming = bookings
        .filter((b) => b.status !== "cancelled" && new Date(b.endsAt).getTime() > nowMs)
        .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());

    if (upcoming.length === 0) {
        return (
            <div className="rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--surface-2))] px-4 py-6 text-center">
                <Calendar className="mx-auto mb-2 size-5 text-[hsl(var(--muted-foreground))]" />
                <p className="text-sm text-[hsl(var(--muted-foreground))]">Your schedule is clear.</p>
                <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">New bookings will appear here when clients choose a time.</p>
            </div>
        );
    }

    const visible = showAll ? upcoming : upcoming.slice(0, MAX_VISIBLE);
    const groups = groupByDay(visible);

    async function handleCancel() {
        if (!cancelTarget) return;
        setCancelPending(true);
        setCancelError(null);
        try {
            await cancelBooking(cancelTarget.id, cancelReason);
            setBookings((prev) => prev.map((b) => (
                b.id === cancelTarget.id
                    ? { ...b, status: "cancelled", cancellationReason: cancelReason, cancelledBy: "host" }
                    : b
            )));
            setCancelTarget(null);
            setCancelReason("");
        } catch (e) {
            setCancelError(e instanceof Error ? e.message : "Could not cancel");
        } finally {
            setCancelPending(false);
        }
    }

    return (
        <div className="flex flex-col gap-5">
            {groups.map(({ label, items }) => (
                <div key={label} className="flex flex-col gap-2">
                    <p className="label-caps text-[hsl(var(--muted-foreground))]">{label}</p>
                    {items.map((b) => {
                        const start = new Date(b.startsAt);
                        const end = new Date(b.endsAt);
                        const durationMin = Math.round((end.getTime() - start.getTime()) / 60000);
                        const imminent = isImminent(start, nowMs);
                        const isLive = start.getTime() <= nowMs && end.getTime() > nowMs;
                        const timeRemaining = isLive ? null : timeRemainingLabel(start);
                        const roomOpen = b.roomStatus === "open";
                        const roomHint = roomAccessHint(b);

                        return (
                            <div
                                key={b.id}
                                className={cn(
                                    "relative flex flex-wrap items-center gap-3 overflow-hidden rounded-xl border px-3 sm:px-4 py-3 transition-colors",
                                    isLive
                                        ? "border-emerald-500/30 bg-emerald-500/5"
                                        : imminent || b === upcoming[0]
                                        ? "border-[hsl(var(--primary))]/30 bg-[hsl(var(--primary))]/5"
                                        : "border-[hsl(var(--border))] bg-[hsl(var(--surface-2))]",
                                )}
                            >
                                <span className={cn(
                                    "absolute inset-y-0 left-0 w-[3px]",
                                    isLive ? "bg-emerald-500" : imminent ? "bg-[hsl(var(--primary))]" : "bg-[hsl(var(--primary))]/40",
                                )} />

                                {/* Time */}
                                <div className="w-16 shrink-0 text-center">
                                    <p className="text-sm font-bold tabular-nums text-[hsl(var(--foreground))]">
                                        {start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true })}
                                    </p>
                                    {isLive ? (
                                        <p className="mt-0.5 text-[10px] font-semibold leading-none text-emerald-500">
                                            Live now
                                        </p>
                                    ) : timeRemaining ? (
                                        <p className={cn(
                                            "mt-0.5 text-[10px] tabular-nums leading-none",
                                            imminent
                                                ? "font-semibold text-[hsl(var(--primary))]"
                                                : "text-[hsl(var(--muted-foreground))]",
                                        )}>
                                            {timeRemaining}
                                        </p>
                                    ) : null}
                                </div>

                                <div className="h-8 w-px shrink-0 bg-[hsl(var(--border))]" />

                                {/* Info */}
                                <div className="min-w-0 flex-[1_1_8rem]">
                                    {b === upcoming[0] && !isLive && <p className="mb-1 text-xs font-semibold text-[hsl(var(--primary))]">Up next</p>}
                                    <p className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
                                        {b.eventTitle ?? "Session"}
                                    </p>
                                    <p className="mt-0.5 truncate text-xs text-[hsl(var(--muted-foreground))]">
                                        {b.guestName}
                                        {durationMin > 0 && <span> · {durationMin} min</span>}
                                    </p>
                                    {!roomOpen && roomHint && (
                                        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                                            {roomHint}
                                        </p>
                                    )}
                                    <EmailReminderNotice startsAt={b.startsAt} currentAt={nowMs} className="mt-1" />
                                </div>

                                {/* Actions */}
                                <div className="ml-auto flex shrink-0 items-center gap-1">
                                    {roomOpen ? (
                                        <Button
                                            asChild
                                            variant={isLive || imminent ? "primary" : "secondary"}
                                            size="sm"
                                        >
                                            <Link href={`/room/${b.meetCode}`} prefetch>
                                                <Video className="size-3.5" />
                                                {isLive ? "Join" : "Open"}
                                            </Link>
                                        </Button>
                                    ) : (
                                        <Button variant="secondary" size="sm" disabled title={roomHint || "Room is not open yet"}>
                                            <Video className="size-3.5" />
                                            Locked
                                        </Button>
                                    )}
                                    <Button
                                        variant="ghost" size="sm"
                                        className="text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive))]/10"
                                        onClick={() => {
                                            setCancelError(null);
                                            setCancelReason("");
                                            setCancelTarget(b);
                                        }}
                                    >
                                        Cancel
                                    </Button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            ))}

            <InlineNotice icon={Info} className="text-xs">
                Rooms open shortly before each session. Guests receive an email if you cancel.
            </InlineNotice>
            {upcoming.length > MAX_VISIBLE && (
                <button
                    onClick={() => setShowAll((v) => !v)}
                    className="cursor-pointer px-1 pt-1 text-xs text-[hsl(var(--primary))] hover:underline text-left"
                >
                    {showAll ? "Show less" : `+ ${upcoming.length - MAX_VISIBLE} more`}
                </button>
            )}

            <ConfirmDialog
                open={cancelTarget !== null}
                title="Cancel booking?"
                description={
                    cancelTarget
                        ? `${cancelTarget.guestName} will be emailed that this booking was cancelled.`
                        : undefined
                }
                reasonLabel="Reason"
                reasonPlaceholder="Share the reason shown to the guest."
                reasonValue={cancelReason}
                reasonRequired
                onReasonChange={setCancelReason}
                confirmLabel="Cancel booking"
                cancelLabel="Keep booking"
                loadingLabel="Cancelling..."
                destructive
                pending={cancelPending}
                error={cancelError}
                onConfirm={handleCancel}
                onOpenChange={(open) => {
                    if (cancelPending) return;
                    if (!open) {
                        setCancelTarget(null);
                        setCancelError(null);
                        setCancelReason("");
                    }
                }}
            />
        </div>
    );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function groupByDay(bookings: HostBooking[]): Array<{ label: string; items: HostBooking[] }> {
    const map = new Map<string, HostBooking[]>();
    for (const b of bookings) {
        const label = relativeDayLabel(new Date(b.startsAt));
        if (!map.has(label)) map.set(label, []);
        map.get(label)!.push(b);
    }
    return Array.from(map.entries()).map(([label, items]) => ({ label, items }));
}

function relativeDayLabel(date: Date): string {
    const today = startOfDay(new Date());
    const d = startOfDay(date);
    const diff = Math.round((d.getTime() - today.getTime()) / 86400000);
    if (diff === 0) return "Today";
    if (diff === 1) return "Tomorrow";
    if (diff < 7) return date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
    return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function isImminent(start: Date, nowMs: number): boolean {
    const ms = start.getTime() - nowMs;
    return ms <= 30 * 60 * 1000 && ms >= -60 * 60 * 1000;
}

function timeRemainingLabel(start: Date): string {
    const ms = start.getTime() - Date.now();
    if (ms < 0) {
        const elapsedMin = Math.floor(Math.abs(ms) / 60000);
        if (elapsedMin < 60) return `started ${elapsedMin}m ago`;
        return "in progress";
    }
    const totalMin = Math.floor(ms / 60000);
    if (totalMin < 1) return "starting now";
    if (totalMin < 60) return `in ${totalMin}m`;
    const hours = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (hours < 24) return remMin > 0 ? `in ${hours}h ${remMin}m` : `in ${hours}h`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    if (days < 7) return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
    return "";
}

function startOfDay(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function roomAccessHint(b: HostBooking): string | null {
    if (b.roomStatus === "open") return "Room is open.";
    if (b.roomStatus === "too_early") {
        if (b.roomOpensAt) return `Room opens ${formatShortDateTime(new Date(b.roomOpensAt))}.`;
        return b.roomMessage ?? "Room opens shortly before the scheduled time.";
    }
    if (b.roomStatus === "ended") return "Room window has ended.";
    if (b.roomStatus === "cancelled") return "Booking was cancelled.";
    return b.roomMessage ?? null;
}

function formatShortDateTime(date: Date): string {
    return date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
    });
}
