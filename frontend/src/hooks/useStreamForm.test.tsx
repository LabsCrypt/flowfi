import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

vi.mock("@/lib/soroban", () => ({
  fetchTokenBalanceDisplay: vi.fn(),
}));

import { fetchTokenBalanceDisplay } from "@/lib/soroban";
import { useStreamForm } from "./useStreamForm";

const WALLET = "GABCDEFGHJKLMNPQRSTUVWXYZ234567ABCDEFGHJKLMNPQRSTUVWXYZ2";

describe("useStreamForm — setMaxAmount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchTokenBalanceDisplay).mockResolvedValue("100");
  });

  it("sets the XLM max to the balance minus the base reserve", async () => {
    const { result } = renderHook(() =>
      useStreamForm({ walletPublicKey: WALLET, initialData: { token: "XLM" } }),
    );

    await waitFor(() => expect(result.current.walletBalance).toBe("100"));

    act(() => result.current.setMaxAmount());

    expect(result.current.formData.amount).toBe("99");
  });

  it("sets the non-XLM max to the full balance", async () => {
    const { result } = renderHook(() =>
      useStreamForm({ walletPublicKey: WALLET, initialData: { token: "USDC" } }),
    );

    await waitFor(() => expect(result.current.walletBalance).toBe("100"));

    act(() => result.current.setMaxAmount());

    expect(result.current.formData.amount).toBe("100");
  });

  it("does nothing when no balance is available", async () => {
    vi.mocked(fetchTokenBalanceDisplay).mockRejectedValue(new Error("offline"));

    const { result } = renderHook(() =>
      useStreamForm({ walletPublicKey: WALLET, initialData: { token: "XLM" } }),
    );

    await waitFor(() =>
      expect(result.current.walletBalanceError).not.toBeNull(),
    );

    act(() => result.current.setMaxAmount());

    expect(result.current.formData.amount).toBe("");
  });
});

describe("useStreamForm — self-recipient (#1632)", () => {
  const SENDER = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
  const OTHER = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";
  const ERROR = "Recipient address cannot be the same as your connected sender wallet";

  beforeEach(() => {
    vi.mocked(fetchTokenBalanceDisplay).mockResolvedValue("1000");
  });

  it("rejects the connected wallet as recipient in step and full validation", () => {
    const { result } = renderHook(() =>
      useStreamForm({ walletPublicKey: SENDER, initialData: { recipient: ` ${SENDER.toLowerCase()} ` } }),
    );

    let stepValid = true;
    act(() => {
      stepValid = result.current.validateStep(2);
    });
    expect(stepValid).toBe(false);
    expect(result.current.errors.recipient).toBe(ERROR);

    act(() => {
      result.current.validateAll();
    });
    expect(result.current.errors.recipient).toBe(ERROR);
  });

  it("accepts another recipient", () => {
    const { result } = renderHook(() =>
      useStreamForm({ walletPublicKey: SENDER, initialData: { recipient: OTHER } }),
    );

    let stepValid = false;
    act(() => {
      stepValid = result.current.validateStep(2);
    });
    expect(stepValid).toBe(true);
    expect(result.current.errors.recipient).toBeUndefined();
  });
});
