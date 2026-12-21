import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import DashboardCalendarPage from "./page";
import { TOKEN_ADDRESSES } from "@/lib/soroban";

const mockUseWallet = vi.fn();

vi.mock("@/context/wallet-context", () => ({
  useWallet: () => mockUseWallet(),
}));

const USER = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";
const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("DashboardCalendarPage (#2115)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders a wallet-connection prompt when hydrated and disconnected instead of infinite loading", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mockUseWallet.mockReturnValue({ session: null, isHydrated: true });

    render(<DashboardCalendarPage />);

    expect(
      screen.getByText(/Connect a wallet to view your cashflow calendar/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Connect Wallet/i }),
    ).toHaveAttribute("href", "/dashboard");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches streams with ?address=, resolves tokenAddress via resolveTokenLabel, and scales ratePerSecond from stroops", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // 1000 stroops/sec = 0.0001 token/sec => 8.64 tokens/day => 259.20 over 30 days
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: "s-1",
            streamId: 1,
            sender: OTHER,
            recipient: USER,
            tokenAddress: TOKEN_ADDRESSES.XLM,
            ratePerSecond: "1000",
            depositedAmount: "10000000000",
            withdrawnAmount: "0",
            startTime: nowSec - 86400,
            endTime: nowSec + 86400 * 60,
            isActive: true,
            status: "active",
          },
          {
            id: "s-2",
            streamId: 2,
            sender: USER,
            recipient: OTHER,
            tokenAddress: "CUNKNOWN1234567890ABCDEF1234567890WXYZ",
            ratePerSecond: "500",
            depositedAmount: "5000000000",
            withdrawnAmount: "0",
            startTime: nowSec - 86400,
            endTime: nowSec + 86400 * 60,
            isActive: true,
            status: "active",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    mockUseWallet.mockReturnValue({
      session: {
        walletId: "freighter",
        walletName: "Freighter",
        publicKey: USER,
        connectedAt: "2026-01-01T00:00:00.000Z",
        network: "testnet",
        mocked: false,
      },
      isHydrated: true,
    });

    render(<DashboardCalendarPage />);

    await waitFor(() => {
      expect(screen.getByText("Cashflow Projection")).toBeInTheDocument();
    });

    // Query parameter uses ?address= instead of ?user=
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = String(fetchMock.mock.calls[0]?.[0] ?? "");
    expect(requestedUrl).toContain(`/v1/streams?address=${encodeURIComponent(USER)}`);
    expect(requestedUrl).not.toContain("?user=");

    // Token symbols resolved via resolveTokenLabel rather than defaulting to "USDC"
    expect(screen.getByRole("option", { name: "XLM" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "CUNKNO...WXYZ" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "USDC" })).not.toBeInTheDocument();

    // Scaled cashflow totals:
    // Incoming: 0.0001 * 86400 * 30 = $259.20
    // Outgoing: 0.00005 * 86400 * 30 = $129.60
    // Net: +$129.60
    expect(screen.getByText("$259.20")).toBeInTheDocument();
    expect(screen.getByText("$129.60")).toBeInTheDocument();
    expect(screen.getByText("+$129.60")).toBeInTheDocument();
  });

  it("renders the error view when fetching streams fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      }),
    );
    mockUseWallet.mockReturnValue({
      session: {
        walletId: "freighter",
        walletName: "Freighter",
        publicKey: USER,
        connectedAt: "2026-01-01T00:00:00.000Z",
        network: "testnet",
        mocked: false,
      },
      isHydrated: true,
    });

    render(<DashboardCalendarPage />);

    await waitFor(() => {
      expect(screen.getByText("Failed to fetch streams")).toBeInTheDocument();
    });
  });
});
