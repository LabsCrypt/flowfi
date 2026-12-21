import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

vi.mock("@/lib/soroban", () => ({
  fetchTokenBalanceDisplay: vi.fn(),
}));

import { fetchTokenBalanceDisplay } from "@/lib/soroban";
import { useStreamForm, type StreamTemplate } from "./useStreamForm";

const WALLET = "GABCDEFGHJKLMNPQRSTUVWXYZ234567ABCDEFGHJKLMNPQRSTUVWXYZ2";
const STORAGE_KEY = "flowfi.test.templates.v1";

describe("useStreamForm — setMaxAmount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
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

describe("useStreamForm — custom template persistence (#2114)", () => {
  const existingTemplate: StreamTemplate = {
    id: "custom-existing-1",
    name: "Contributor Payroll",
    description: "Tag: payroll",
    values: {
      token: "USDC",
      amount: "2500",
      duration: "30",
      durationUnit: "days",
      descriptionTag: "payroll",
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(fetchTokenBalanceDisplay).mockResolvedValue("10000");
  });

  it("loads persisted custom templates on mount without overwriting localStorage with []", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([existingTemplate]));
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    const { result } = renderHook(() =>
      useStreamForm({ templateStorageKey: STORAGE_KEY }),
    );

    expect(result.current.customTemplates).toEqual([existingTemplate]);
    expect(
      result.current.allTemplates.some((t) => t.id === existingTemplate.id),
    ).toBe(true);

    // Ensure any async effects settle without wiping storage
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).toEqual([
      existingTemplate,
    ]);
    expect(setItemSpy).not.toHaveBeenCalledWith(STORAGE_KEY, "[]");
    setItemSpy.mockRestore();
  });

  it("persists newly saved and deleted templates across remounts", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([existingTemplate]));

    const first = renderHook(() =>
      useStreamForm({
        templateStorageKey: STORAGE_KEY,
        initialData: { token: "XLM", amount: "500", duration: "14" },
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      const error = first.result.current.saveCustomTemplate("Biweekly Grant");
      expect(error).toBeNull();
    });

    expect(first.result.current.customTemplates).toHaveLength(2);
    first.unmount();

    const second = renderHook(() =>
      useStreamForm({ templateStorageKey: STORAGE_KEY }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(second.result.current.customTemplates).toHaveLength(2);
    expect(second.result.current.customTemplates[0]?.name).toBe("Biweekly Grant");
    expect(second.result.current.customTemplates[1]?.id).toBe(existingTemplate.id);

    act(() => {
      second.result.current.deleteCustomTemplate(existingTemplate.id);
    });

    expect(second.result.current.customTemplates).toHaveLength(1);
    const storedAfterDelete = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "[]",
    ) as StreamTemplate[];
    expect(storedAfterDelete).toHaveLength(1);
    expect(storedAfterDelete[0]?.name).toBe("Biweekly Grant");
  });

  it("does not overwrite the new storage key when templateStorageKey changes", async () => {
    const keyA = "flowfi.test.templates.a";
    const keyB = "flowfi.test.templates.b";
    const templateB: StreamTemplate = {
      ...existingTemplate,
      id: "custom-b-1",
      name: "Treasury Top-up",
    };

    localStorage.setItem(keyA, JSON.stringify([existingTemplate]));
    localStorage.setItem(keyB, JSON.stringify([templateB]));

    const { result, rerender } = renderHook(
      ({ storageKey }) => useStreamForm({ templateStorageKey: storageKey }),
      { initialProps: { storageKey: keyA } },
    );

    expect(result.current.customTemplates).toEqual([existingTemplate]);

    rerender({ storageKey: keyB });

    await waitFor(() =>
      expect(result.current.customTemplates).toEqual([templateB]),
    );
    expect(JSON.parse(localStorage.getItem(keyB) ?? "[]")).toEqual([templateB]);
  });
});
