"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { ArrowLeft, Calendar as CalendarIcon, Filter, Wallet } from "lucide-react";
import { useWallet } from "@/context/wallet-context";
import { STROOPS_DIVISOR, getApiBaseUrl, toTokenAmount } from "@/lib/api/_shared";
import { resolveTokenLabel } from "@/lib/tokens";
import { logger } from "@/lib/logger";
import { CalendarView } from "@/components/dashboard/CalendarView";
import { CashflowChart } from "@/components/dashboard/CashflowChart";

interface Stream {
  id: string;
  streamId: number;
  sender: string;
  recipient: string;
  tokenSymbol: string;
  ratePerSecond: number;
  depositedAmount: string;
  withdrawnAmount: string;
  startTime: number;
  endTime?: number;
  isActive: boolean;
  isPaused?: boolean;
  status: string;
}

const API_BASE_URL = `${getApiBaseUrl()}/v1`;

function scaleRatePerSecond(raw: unknown): number {
  if (typeof raw === "string" && raw.trim() !== "") {
    const scaled = toTokenAmount(raw);
    return Number.isFinite(scaled) ? scaled : 0;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw / STROOPS_DIVISOR;
  }
  return 0;
}

function resolveStreamTokenSymbol(stream: Record<string, unknown>): string {
  if (typeof stream.tokenSymbol === "string" && stream.tokenSymbol.trim() !== "") {
    return stream.tokenSymbol.trim();
  }
  const tokenAddress =
    typeof stream.tokenAddress === "string" ? stream.tokenAddress.trim() : "";
  if (tokenAddress) {
    return resolveTokenLabel(tokenAddress);
  }
  return "UNKNOWN";
}

export default function DashboardCalendarPage() {
  const { session, isHydrated } = useWallet();
  const publicKey = session?.publicKey ?? null;
  const [streams, setStreams] = useState<Stream[]>([]);
  const [loadedForKey, setLoadedForKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loading = Boolean(isHydrated && publicKey && loadedForKey !== publicKey);

  // Filters
  const [selectedToken, setSelectedToken] = useState("all");
  const [direction, setDirection] = useState<"all" | "incoming" | "outgoing">("all");
  const [projectionDays, setProjectionDays] = useState<7 | 30 | 90>(30);

  // Load streams on mount / wallet change
  useEffect(() => {
    if (!isHydrated || !publicKey) return;

    const controller = new AbortController();

    void (async () => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/streams?address=${encodeURIComponent(publicKey)}`,
          { signal: controller.signal }
        );

        if (!response.ok) {
          throw new Error("Failed to fetch streams");
        }

        const data = await response.json();
        const streamList = Array.isArray(data) ? data : data.data ?? [];

        // Map API response to our Stream type
        const mappedStreams: Stream[] = streamList.map((s: Record<string, unknown>) => ({
          id: s.id as string,
          streamId: s.streamId as number,
          sender: s.sender as string,
          recipient: s.recipient as string,
          tokenSymbol: resolveStreamTokenSymbol(s),
          ratePerSecond: scaleRatePerSecond(s.ratePerSecond),
          depositedAmount: (s.depositedAmount as string) || "0",
          withdrawnAmount: (s.withdrawnAmount as string) || "0",
          startTime: s.startTime as number,
          endTime: s.endTime as number | undefined,
          isActive: s.isActive as boolean,
          isPaused: s.isPaused as boolean,
          status: (s.status as string) || "unknown",
        }));

        setStreams(mappedStreams);
        setError(null);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        logger.error("Failed to fetch streams:", err);
        setError(err instanceof Error ? err.message : "Failed to load streams");
      } finally {
        if (!controller.signal.aborted) {
          setLoadedForKey(publicKey);
        }
      }
    })();

    return () => controller.abort();
  }, [isHydrated, publicKey]);

  // Get unique tokens from streams
  const uniqueTokens = React.useMemo(() => {
    const tokens = new Set(streams.map((s) => s.tokenSymbol));
    return ["all", ...Array.from(tokens)];
  }, [streams]);

  if (!isHydrated) {
    return (
      <main className="min-h-screen p-4 md:p-8 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black">
        <div className="max-w-6xl mx-auto space-y-6">
          <div className="flex items-center gap-4">
            <div className="h-9 w-9 rounded-lg bg-slate-800/60 animate-pulse" />
            <div className="space-y-2">
              <div className="h-3 w-24 rounded-full bg-slate-800/60 animate-pulse" />
              <div className="h-6 w-40 rounded-md bg-slate-800/60 animate-pulse" />
            </div>
          </div>
          <div className="glass-card p-6 h-96 animate-pulse" />
        </div>
      </main>
    );
  }

  if (!publicKey) {
    return (
      <main className="min-h-screen p-4 md:p-8 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black">
        <div className="max-w-6xl mx-auto space-y-6">
          <div className="flex items-center gap-4">
            <Link
              href="/dashboard"
              aria-label="Back to Dashboard"
              className="p-2 rounded-lg hover:bg-white/5 transition-colors"
            >
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </Link>
            <div>
              <h1 className="text-2xl font-bold">Cashflow Calendar</h1>
              <p className="text-slate-400 text-sm">
                Visualize your stream timelines and project net cashflow
              </p>
            </div>
          </div>

          <section className="glass-card rounded-2xl border-slate-800 p-8 text-center space-y-4">
            <Wallet className="h-12 w-12 text-accent mx-auto" aria-hidden="true" />
            <h2 className="text-xl font-semibold">
              Connect a wallet to view your cashflow calendar
            </h2>
            <p className="text-slate-400 text-sm max-w-md mx-auto">
              Once your Stellar wallet is connected, this page will load your
              active streams and project your incoming and outgoing cashflow.
            </p>
            <div>
              <Link
                href="/dashboard"
                className="inline-flex items-center justify-center rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-slate-950 hover:opacity-90 transition-opacity"
              >
                Connect Wallet
              </Link>
            </div>
          </section>
        </div>
      </main>
    );
  }

  if (loading) {
    return (
      <main className="min-h-screen p-4 md:p-8 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black">
        <div className="max-w-6xl mx-auto space-y-6">
          <div className="flex items-center gap-4">
            <div className="h-9 w-9 rounded-lg bg-slate-800/60 animate-pulse" />
            <div className="space-y-2">
              <div className="h-3 w-24 rounded-full bg-slate-800/60 animate-pulse" />
              <div className="h-6 w-40 rounded-md bg-slate-800/60 animate-pulse" />
            </div>
          </div>
          <div className="glass-card p-6 h-96 animate-pulse" />
          <div className="glass-card p-6 h-64 animate-pulse" />
        </div>
      </main>
    );
  }

  if (error) {
    return (
      <main className="min-h-screen p-4 md:p-8 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black">
        <div className="max-w-6xl mx-auto">
          <div className="glass-card p-8 text-center">
            <CalendarIcon className="h-12 w-12 text-red-400 mx-auto mb-4" />
            <p className="text-red-400 mb-4">{error}</p>
            <Link href="/dashboard" className="text-accent hover:underline">
              ← Back to Dashboard
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen p-4 md:p-8 bg-gradient-to-br from-zinc-950 via-zinc-900 to-black">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center gap-4">
          <Link
            href="/dashboard"
            aria-label="Back to Dashboard"
            className="p-2 rounded-lg hover:bg-white/5 transition-colors"
          >
            <ArrowLeft className="h-5 w-5" aria-hidden="true" />
          </Link>
          <div>
            <h1 className="text-2xl font-bold">Cashflow Calendar</h1>
            <p className="text-slate-400 text-sm">
              Visualize your stream timelines and project net cashflow
            </p>
          </div>
        </div>

        {/* Filters */}
        <div className="glass-card rounded-2xl border-slate-800 p-4">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <Filter className="h-4 w-4 text-slate-400" aria-hidden="true" />
              <span className="text-sm text-slate-400">Filters:</span>
            </div>

            {/* Token filter */}
            <select
              aria-label="Filter by token"
              value={selectedToken}
              onChange={(e) => setSelectedToken(e.target.value)}
              className="px-3 py-1.5 text-sm rounded-lg bg-slate-800/50 border border-slate-700 outline-none focus:border-accent"
            >
              {uniqueTokens.map((token) => (
                <option key={token} value={token}>
                  {token === "all" ? "All Tokens" : token}
                </option>
              ))}
            </select>

            {/* Direction filter */}
            <select
              aria-label="Filter by direction"
              value={direction}
              onChange={(e) => setDirection(e.target.value as typeof direction)}
              className="px-3 py-1.5 text-sm rounded-lg bg-slate-800/50 border border-slate-700 outline-none focus:border-accent"
            >
              <option value="all">All Directions</option>
              <option value="incoming">Incoming</option>
              <option value="outgoing">Outgoing</option>
            </select>
          </div>
        </div>

        {/* Calendar View */}
        <CalendarView
          streams={streams}
          selectedToken={selectedToken}
          direction={direction}
          userPublicKey={session?.publicKey}
        />

        {/* Cashflow Chart */}
        <CashflowChart
          streams={streams}
          userPublicKey={session?.publicKey}
          days={projectionDays}
          onDaysChange={setProjectionDays}
          tokenFilter={selectedToken}
        />
      </div>
    </main>
  );
}
