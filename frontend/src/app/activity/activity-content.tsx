"use client";

import { useState, useEffect, useCallback } from "react";
import { useWallet } from "@/context/wallet-context";
import { ActivityHistory } from "@/components/dashboard/ActivityHistory";
import { BackendStreamEvent } from "@/lib/api-types";
import { Button } from "@/components/ui/Button";
import { Loader2, Download } from "lucide-react";
import { formatAmount } from "@/utils/amount";
import { downloadCSV } from "@/utils/csvExport";
import { getApiBaseUrl } from "@/lib/api/_shared";
import { useAsyncPageData } from "@/hooks/useAsyncPageData";
import { useI18n } from "@/context/i18n-provider";
import type { TranslationKey } from "@/locales";
import { logger } from "@/lib/logger";

const PAGE_SIZE = 10;
const API_BASE_URL = getApiBaseUrl();

const TABS: { id: string; labelKey: TranslationKey }[] = [
  { id: "ALL", labelKey: "activity.tab.all" },
  { id: "CREATED", labelKey: "activity.tab.created" },
  { id: "WITHDRAWN", labelKey: "activity.tab.withdrawals" },
  { id: "TOPPED_UP", labelKey: "activity.tab.topUps" },
  { id: "CANCELLED", labelKey: "activity.tab.cancellations" },
  { id: "PAUSED", labelKey: "activity.tab.pausedResumed" },
];

/**
 * Parse a backend amount into a bigint without throwing. Backend amounts are
 * raw stroop integers, but a malformed payload (decimal string, garbage, or
 * an empty value) must degrade to "0" instead of crashing CSV export.
 */
const toSafeBigInt = (raw: string): bigint | null => {
  if (!/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
};

export default function ActivityContent() {
  const { session, status } = useWallet();
  const { t } = useI18n();
  const [events, setEvents] = useState<BackendStreamEvent[]>([]);
  const [activeTab, setActiveTab] = useState("ALL");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);

  const fetchActivity = useCallback(
    async (pageNum: number, tab: string, append: boolean = false, signal?: AbortSignal) => {
      if (!session?.publicKey) return;
      setLoading(true);
      setError(null);

      try {
        const typeFilter = tab === "PAUSED" ? "PAUSED,RESUMED" : tab;
        const typeQuery = tab === "ALL" ? "" : `&type=${encodeURIComponent(typeFilter)}`;
        const url =
          `${API_BASE_URL}/v1/events?address=${encodeURIComponent(session.publicKey)}` +
          `&page=${pageNum}&limit=${PAGE_SIZE}${typeQuery}`;

        const response = await fetch(url, { signal });
        if (!response.ok) {
          throw new Error(`Failed to fetch activity (${response.status})`);
        }
        const data = await response.json();

        const next: BackendStreamEvent[] = Array.isArray(data?.events)
          ? data.events
          : [];

        setEvents((prev) => (append ? [...prev, ...next] : next));

        if (typeof data?.hasMore === "boolean") {
          setHasMore(data.hasMore);
        } else {
          setHasMore(next.length === PAGE_SIZE);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        logger.error("Failed to fetch activity:", error);
        if (!append) setEvents([]);
        setHasMore(false);
        setError(t("activity.error"));
      } finally {
        // An aborted request belongs to a superseded fetch (tab switch,
        // unmount, newer page load). Clearing the spinner here would wipe the
        // loading state of whichever request replaced it.
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [session, t],
  );

  useEffect(() => {
    if (status !== "connected") return;
    const controller = new AbortController();
    const initLoad = async () => {
      await fetchActivity(1, activeTab, false, controller.signal);
    };
    void initLoad();
    return () => controller.abort();
  }, [activeTab, status, fetchActivity]);

  const loadMore = () => {
    const nextPage = page + 1;
    setPage(nextPage);
    fetchActivity(nextPage, activeTab, true);
  };

  const view = useAsyncPageData({
    enabled: status === "connected",
    isLoading: loading,
    isError: error !== null,
    isEmpty: events.length === 0,
    error,
  });

  const handleExportCSV = () => {
    const csvData = events.map((event) => {
      const rawAmount = typeof event.amount === "string" ? event.amount.trim() : "";
      const amount = rawAmount ? toSafeBigInt(rawAmount) : null;
      if (rawAmount && amount === null) {
        logger.warn("Skipping malformed activity amount during CSV export:", rawAmount);
      }
      return {
        'Stream ID': event.streamId,
        'Event Type': event.eventType,
        'Amount': amount !== null ? formatAmount(amount, 7) : '0',
        'Timestamp': new Date(event.timestamp * 1000).toLocaleString(),
        'Transaction Hash': event.transactionHash,
        'Ledger': event.ledgerSequence,
      };
    });
    downloadCSV(csvData, `flowfi-activity-${Date.now()}.csv`);
  };

  if (!view.isEnabled) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
        <h1 className="text-2xl font-bold mb-2 text-white">{t("activity.accessDenied")}</h1>
        <p className="text-slate-400">
          {t("activity.connectWallet")}
        </p>
      </div>
    );
  }

  return (
    <main className="max-w-4xl mx-auto py-8 px-4 sm:px-6">
      <header className="mb-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-white mb-2">{t("activity.title")}</h1>
          <p className="text-slate-400">
            {t("activity.subtitle")}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={handleExportCSV}
          disabled={events.length === 0}
          className="sm:w-auto w-full"
        >
          <Download className="h-4 w-4 mr-2" />
          {t("activity.exportCsv")}
        </Button>
      </header>

      {/* Tabs */}
      <div
        role="tablist"
        aria-label={t("activity.tabsLabel")}
        className="flex gap-2 overflow-x-auto pb-4 mb-6 no-scrollbar"
      >
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => {
              setActiveTab(tab.id);
              setPage(1);
            }}
            className={`px-4 py-2 rounded-full text-sm font-medium transition-all whitespace-nowrap border ${
              activeTab === tab.id
                ? "bg-accent text-white border-accent"
                : "bg-white/5 text-slate-400 border-white/10 hover:bg-white/10"
            }`}
          >
            {t(tab.labelKey)}
          </button>
        ))}
      </div>

      <ActivityHistory events={events} isLoading={loading && events.length === 0} />

      {view.isError && (
        <div role="alert" className="mt-6 text-center">
          <p className="text-slate-400">{view.error}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setPage(1);
              void fetchActivity(1, activeTab);
            }}
            disabled={loading}
          >
            {t("activity.retry")}
          </Button>
        </div>
      )}

      {hasMore && (
        <div className="mt-12 flex justify-center">
          <Button
            variant="secondary"
            onClick={loadMore}
            disabled={loading}
            className="w-full sm:w-auto min-w-[200px]"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            {t("activity.loadMore")}
          </Button>
        </div>
      )}
    </main>
  );
}
