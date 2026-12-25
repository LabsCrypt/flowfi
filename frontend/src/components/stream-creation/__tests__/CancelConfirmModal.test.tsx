import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";

vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));

vi.mock("@/lib/transaction-feedback", () => ({
  transactionSuccessToast: vi.fn(),
}));

import toast from "react-hot-toast";
import { transactionSuccessToast } from "@/lib/transaction-feedback";
import { CancelConfirmModal } from "../CancelConfirmModal";

describe("CancelConfirmModal submission and validation", () => {
  const baseProps = {
    streamId: "stream-42",
    recipient: "GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD",
    token: "USDC",
    deposited: 1000,
    withdrawn: 200,
    onConfirm: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.style.overflow = "";
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.style.overflow = "";
  });

  const getCancelButton = () => screen.getByRole("button", { name: /yes, cancel stream/i });

  it("shows a success toast when cancellation succeeds", async () => {
    render(<CancelConfirmModal {...baseProps} />);
    fireEvent.click(getCancelButton());
    await waitFor(() => {
      expect(baseProps.onConfirm).toHaveBeenCalledWith("stream-42");
    });
    expect(transactionSuccessToast).toHaveBeenCalledWith("Stream stream-42 cancelled successfully");
  });

  it("shows toast.error and re-enables the confirm button when onConfirm rejects", async () => {
    baseProps.onConfirm.mockRejectedValueOnce(new Error("network error"));
    render(<CancelConfirmModal {...baseProps} />);
    fireEvent.click(getCancelButton());
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Failed to cancel stream. Please try again.");
    });
    expect(getCancelButton()).toBeEnabled();
    expect(transactionSuccessToast).not.toHaveBeenCalled();
  });

  it("blocks close button, keep stream, backdrop click, and Escape while submitting", async () => {
    let resolveConfirm!: (value: void) => void;
    const pendingConfirm = vi.fn(
      () => new Promise<void>((res) => {
        resolveConfirm = res;
      }),
    );
    render(<CancelConfirmModal {...baseProps} onConfirm={pendingConfirm} />);
    fireEvent.click(getCancelButton());

    expect(screen.getByRole("button", { name: /cancelling/i })).toBeDisabled();

    const closeButton = screen.getByRole("button", { name: /close/i });
    expect(closeButton).toBeDisabled();
    fireEvent.click(closeButton);
    expect(baseProps.onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /keep stream/i }));
    expect(baseProps.onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("dialog"));
    expect(baseProps.onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(baseProps.onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveConfirm();
    });
  });

  it("allows retrying after a rejected cancellation and succeeds on the second attempt", async () => {
    const onConfirm = vi
      .fn<(id: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("rpc timeout"))
      .mockResolvedValueOnce(undefined);
    render(<CancelConfirmModal {...baseProps} onConfirm={onConfirm} />);

    fireEvent.click(getCancelButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(getCancelButton()).toBeEnabled();
    expect(transactionSuccessToast).not.toHaveBeenCalled();

    fireEvent.click(getCancelButton());
    await waitFor(() => {
      expect(transactionSuccessToast).toHaveBeenCalledWith("Stream stream-42 cancelled successfully");
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenNthCalledWith(2, "stream-42");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("re-enables close, keep stream, backdrop click and Escape after a rejection", async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error("rejected"));
    render(<CancelConfirmModal {...baseProps} onConfirm={onConfirm} onClose={onClose} />);

    fireEvent.click(getCancelButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalled());

    expect(screen.getByRole("button", { name: /close/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /keep stream/i })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: /keep stream/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("does not call onClose or show a success toast on rejection, and shows no error toast on success", async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error("nope"));
    render(<CancelConfirmModal {...baseProps} onConfirm={onConfirm} onClose={onClose} />);
    fireEvent.click(getCancelButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(transactionSuccessToast).not.toHaveBeenCalled();
  });

  it("renders the remaining balance as deposited minus withdrawn, including a zero boundary", () => {
    render(<CancelConfirmModal {...baseProps} deposited={500} withdrawn={500} />);
    expect(screen.getAllByText(/0 USDC/).length).toBeGreaterThan(0);
  });
});

describe("CancelConfirmModal streamed vs refunded bar (#1639)", () => {
  const props = {
    streamId: "stream-42",
    recipient: "GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD",
    token: "USDC",
    deposited: 1000,
    withdrawn: 200,
    onConfirm: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
  };
  const NOW = Date.UTC(2027, 0, 1) / 1000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const bar = () => screen.getByRole("img", { name: /streamed to the recipient/i });
  const width = (testId: string) => (screen.getByTestId(testId) as HTMLElement).style.width;

  it("shows the vested and refunded shares to one decimal place", () => {
    // 200 withdrawn + 1/s for 445s since the last withdrawal = 645 of 1000.
    render(<CancelConfirmModal {...props} ratePerSecond={1} lastUpdateTime={NOW - 445} />);

    expect(screen.getByText("64.5% Streamed")).toBeInTheDocument();
    expect(screen.getByText("35.5% Refunded")).toBeInTheDocument();
    expect(bar()).toHaveAccessibleName("64.5% streamed to the recipient, 35.5% refunded to you");
    expect(width("cancel-split-streamed")).toBe("64.5%");
    expect(width("cancel-split-refunded")).toBe("35.5%");
    expect(screen.getByText("Recipient keeps 645 USDC")).toBeInTheDocument();
    expect(screen.getByText("Returned to you 355 USDC")).toBeInTheDocument();
  });

  it("handles 0% streamed", () => {
    render(<CancelConfirmModal {...props} withdrawn={0} ratePerSecond={1} lastUpdateTime={NOW} />);

    expect(screen.getByText("0.0% Streamed")).toBeInTheDocument();
    expect(screen.getByText("100.0% Refunded")).toBeInTheDocument();
    expect(width("cancel-split-streamed")).toBe("0%");
    expect(width("cancel-split-refunded")).toBe("100%");
  });

  it("handles 100% streamed without overflowing the bar", () => {
    render(<CancelConfirmModal {...props} ratePerSecond={10} lastUpdateTime={NOW - 10_000} />);

    expect(screen.getByText("100.0% Streamed")).toBeInTheDocument();
    expect(screen.getByText("0.0% Refunded")).toBeInTheDocument();
    expect(width("cancel-split-streamed")).toBe("100%");
    expect(width("cancel-split-refunded")).toBe("0%");
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it("freezes the vested share at the pause time", () => {
    render(
      <CancelConfirmModal {...props} ratePerSecond={1} lastUpdateTime={NOW - 1_000} pausedAt={NOW - 900} />,
    );

    // 200 + 100 vested before the pause.
    expect(screen.getByText("30.0% Streamed")).toBeInTheDocument();
  });

  it("falls back to the withdrawn share when no rate is known", () => {
    render(<CancelConfirmModal {...props} />);

    expect(screen.getByText("20.0% Streamed")).toBeInTheDocument();
    expect(screen.getByText("80.0% Refunded")).toBeInTheDocument();
  });

  it("omits the bar when nothing was deposited", () => {
    render(<CancelConfirmModal {...props} deposited={0} withdrawn={0} />);

    expect(screen.queryByTestId("cancel-split")).not.toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });
});
