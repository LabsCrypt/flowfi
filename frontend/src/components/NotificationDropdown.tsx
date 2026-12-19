"use client";

import React, { useState, useEffect, useCallback, useId, useRef } from "react";
import { useRouter } from "next/navigation";
import { useStreamEvents } from "@/hooks/useStreamEvents";
import { formatAmount, getDefaultTokenDecimals } from "@/utils/amount";
import { logger } from "@/lib/logger";
import { Button } from "./ui/Button";

/**
 * Parse an SSE payload amount into a display value without throwing.
 *
 * This component lives in the root layout's navbar, so a single malformed
 * amount (decimal string, exponent notation, or garbage) would otherwise
 * crash the whole app. Amounts that cannot be parsed degrade to "0".
 */
const formatAmountSafe = (amount: unknown, tokenSymbol: string): string => {
    const decimals = getDefaultTokenDecimals(tokenSymbol);
    const raw = typeof amount === "string" ? amount.trim() : "";
    if (!raw) return "0";
    try {
        return formatAmount(BigInt(raw), decimals);
    } catch {
        logger.warn("NotificationDropdown: ignoring malformed SSE amount:", raw);
        return "0";
    }
};

interface NotificationDropdownProps {
    publicKey: string;
}

interface NotificationItem {
    id: string;
    streamId: number;
    type: string;
    message: string;
    timestamp: number;
    read: boolean;
}

export const NotificationDropdown: React.FC<NotificationDropdownProps> = ({ publicKey }) => {
    const router = useRouter();
    const [isOpen, setIsOpen] = useState(false);
    const [notifications, setNotifications] = useState<NotificationItem[]>([]);
    const [unreadCount, setUnreadCount] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const panelId = useId();
    const isOpenRef = useRef(isOpen);
    // Events already turned into notifications. The stream hook keeps the same
    // event objects as it prepends new ones, so identity tells new from seen.
    const processedEventsRef = useRef(new WeakSet<object>());
    // Disambiguates notification IDs for same-type events in the same millisecond.
    const notificationSeqRef = useRef(0);

    const { events: streamEvents, connected } = useStreamEvents({
        userPublicKeys: [publicKey],
        autoReconnect: true,
    });

    const formatEventMessage = useCallback((event: { type: string; data?: Record<string, unknown> }): string => {
        const data = (event.data || {}) as Record<string, unknown>;
        const streamId = (data.streamId as number) || 0;
        const tokenSymbol = (data.tokenSymbol as string) || "USDC";
        const amount = formatAmountSafe(data.amount, tokenSymbol);
        const eventType = event.type.toLowerCase();

        switch (eventType) {
            case "created":
            case "stream.created":
                return `New stream #${streamId} created`;

            case "topped_up":
            case "stream.topped_up":
                return `Stream #${streamId} was topped up by ${amount} ${tokenSymbol}`;

            case "withdrawn":
            case "stream.withdrawn":
                return `You received ${amount} ${tokenSymbol} from stream #${streamId}`;

            case "cancelled":
            case "stream.cancelled":
                return `Stream #${streamId} was cancelled — refund incoming`;

            case "completed":
            case "stream.completed":
                return `Stream #${streamId} completed`;

            case "paused":
            case "stream.paused":
                return `Stream #${streamId} was paused`;

            case "resumed":
            case "stream.resumed":
                return `Stream #${streamId} was resumed`;

            case "fee_collected":
            case "stream.fee_collected":
                return `Fee collected from stream #${streamId}`;

            case "fee_config_updated":
            case "stream.fee_config_updated":
                return "Stream fee configuration was updated";

            case "admin_transferred":
            case "stream.admin_transferred":
                return "Stream admin role was transferred";

            default:
                return `Activity on stream #${streamId}`;
        }
    }, []);

    useEffect(() => {
        isOpenRef.current = isOpen;
    }, [isOpen]);

    // Only derive notifications from events that have not been seen yet, so
    // the badge grows by exactly one per new event and opening or closing the
    // dropdown never re-counts the buffered history.
    useEffect(() => {
        const freshEvents = streamEvents.filter((event) => !processedEventsRef.current.has(event));
        if (freshEvents.length === 0) return;

        freshEvents.forEach((event) => processedEventsRef.current.add(event));

        const read = isOpenRef.current;
        const newNotifications = freshEvents.map((event) => ({
            id: `sse-${event.type}-${event.timestamp}-${notificationSeqRef.current++}`,
            streamId: ((event.data as Record<string, unknown>)?.streamId as number) || 0,
            type: event.type,
            message: formatEventMessage(event as { type: string; data?: Record<string, unknown> }),
            timestamp: event.timestamp,
            read,
        }));

        queueMicrotask(() => {
            setNotifications((prev) => [...newNotifications, ...prev].slice(0, 20));

            if (!read) {
                setUnreadCount((prev) => prev + newNotifications.length);
            }
        });
    }, [streamEvents, formatEventMessage]);

    /** Close the panel and put focus back on the bell that opened it. */
    const closeAndRestoreFocus = useCallback(() => {
        setIsOpen(false);
        triggerRef.current?.focus();
    }, []);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                // Keyboard dismissal returns focus to the bell (#1636), so the
                // user is not left on a control that just disappeared.
                event.preventDefault();
                closeAndRestoreFocus();
                return;
            }

            if (event.key === "Tab" && containerRef.current && isOpen) {
                const focusableElements = containerRef.current.querySelectorAll<HTMLElement>(
                    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
                );
                if (focusableElements.length === 0) return;

                const firstElement = focusableElements[0];
                const lastElement = focusableElements[focusableElements.length - 1];

                if (event.shiftKey) {
                    if (document.activeElement === firstElement) {
                        event.preventDefault();
                        lastElement?.focus();
                    }
                } else {
                    if (document.activeElement === lastElement) {
                        event.preventDefault();
                        firstElement?.focus();
                    }
                }
            }
        };

        if (isOpen) {
            document.addEventListener("mousedown", handleClickOutside);
            document.addEventListener("keydown", handleKeyDown);
        }

        return () => {
            document.removeEventListener("mousedown", handleClickOutside);
            document.removeEventListener("keydown", handleKeyDown);
        };
    }, [isOpen, closeAndRestoreFocus]);

    const handleDropdownOpen = useCallback(() => {
        // Read the toggled state from the ref instead of the render closure:
        // the updater form of setIsOpen cannot run the read-marking side
        // effects below without making them impure.
        const next = !isOpenRef.current;
        isOpenRef.current = next;
        setIsOpen(next);

        if (next) {
            setUnreadCount(0);
            setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
        }
    }, []);

    return (
        <div className="relative" ref={containerRef}>
            {/* Announces new arrivals; empty (and so silent) when there are none,
                rather than reading out "0 new notifications" on every open. */}
            <span role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="notifications-live-region">
                {unreadCount > 0
                    ? `${unreadCount} new notification${unreadCount === 1 ? "" : "s"}`
                    : ""}
            </span>
            <button
                ref={triggerRef}
                type="button"
                onClick={handleDropdownOpen}
                aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ""}`}
                aria-expanded={isOpen}
                // The panel is a dialog (a heading, a list and actions), not a
                // menu of menuitems, so the popup type says "dialog".
                aria-haspopup="dialog"
                aria-controls={isOpen ? panelId : undefined}
                className="relative p-2 text-slate-400 hover:text-accent transition-colors"
                disabled={!connected}
            >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="2"
                        d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
                />
                </svg>

                {unreadCount > 0 && (
                    <span className="absolute top-0 right-0 h-5 w-5 bg-accent rounded-full border-2 border-background flex items-center justify-center text-xs font-bold text-white">
                        {unreadCount > 9 ? "9+" : unreadCount}
                    </span>
                )}

                {!connected && unreadCount === 0 && (
                    <span className="absolute bottom-0 right-0 h-2 w-2 bg-red-500 rounded-full border-2 border-background" />
                )}
            </button>

            {isOpen && (
                <div
                    id={panelId}
                    role="dialog"
                    aria-label="Notifications"
                    className="absolute right-0 mt-2 w-80 bg-background/95 backdrop-blur-md border border-glass-border rounded-2xl shadow-2xl z-[100] overflow-hidden animate-in fade-in slide-in-from-top-2"
                >
                    <div className="p-4 border-b border-glass-border flex justify-between items-center">
                        <h3 className="font-bold text-white">Notifications</h3>

                        <div className="flex items-center gap-2">
                            {!connected && <span className="text-xs text-red-400">Reconnecting...</span>}

                            <button
                                type="button"
                                onClick={closeAndRestoreFocus}
                                aria-label="Close notifications"
                                className="text-slate-400 hover:text-white"
                            >
                                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                                </svg>
                            </button>
                        </div>
                    </div>

                    <div className="max-h-96 overflow-y-auto">
                        {notifications.length > 0 ? (
                            <div className="divide-y divide-glass-border">
                                {notifications.map((notification) => (
                                    <div
                                        key={notification.id}
                                        className={`p-4 hover:bg-white/5 transition-colors ${
                                            !notification.read ? "bg-white/2" : ""
                                        }`}
                                    >
                                        <p className="text-sm text-white font-medium">{notification.message}</p>
                                        <p className="text-xs text-slate-400 mt-1">
                                            {new Date(notification.timestamp).toLocaleString()}
                                        </p>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div
                                data-testid="notifications-empty-state"
                                className="p-8 flex flex-col items-center text-center"
                            >
                                <svg
                                    aria-hidden="true"
                                    className="w-8 h-8 mb-3 text-slate-600"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                >
                                    <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        strokeWidth="1.5"
                                        d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
                                    />
                                </svg>

                                <p className="text-sm font-medium text-white">
                                    {connected ? "No notifications yet" : "Connecting to live updates..."}
                                </p>
                                <p className="mt-1 text-xs text-slate-400">
                                    {connected
                                        ? "You're all caught up. Stream activity will show up here."
                                        : "We'll show your stream activity as soon as the connection is back."}
                                </p>
                            </div>
                        )}
                    </div>

                    <div className="p-3 border-t border-glass-border">
                        <Button
                            variant="ghost"
                            size="sm"
                            className="w-full text-xs"
                            onClick={() => {
                                setIsOpen(false);
                                router.push("/activity");
                            }}
                        >
                            View All Activity
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
};