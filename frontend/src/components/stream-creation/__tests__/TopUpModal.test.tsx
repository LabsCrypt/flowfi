import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));

vi.mock("@/lib/transaction-feedback", () => ({
  transactionSuccessToast: vi.fn(),
}));

import toast from "react-hot-toast";
import { transactionSuccessToast } from "@/lib/transaction-feedback";
import { TopUpModal } from "../TopUpModal";

describe("TopUpModal", () => {
  const baseProps = {
    streamId: "stream-42",
    token: "USDC",
    currentDeposited: 500,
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

  const getAmountInput = () => screen.getByLabelText(/amount to add/i) as HTMLInputElement;
  const getConfirmButton = () => screen.getByRole("button", { name: /confirm top up/i });

  it("renders stream info and current balance", () => {
    render(<TopUpModal {...baseProps} />);
    expect(screen.getByText("Top Up Stream")).toBeInTheDocument();
    expect(screen.getByText(/500 USDC/)).toBeInTheDocument();
  });

  describe("amount validation", () => {
    it("shows an error and does not submit when the amount is empty", () => {
      render(<TopUpModal {...baseProps} />);
      fireEvent.click(getConfirmButton());
      expect(screen.getByText("Amount is required")).toBeInTheDocument();
      expect(baseProps.onConfirm).not.toHaveBeenCalled();
    });

    it("shows an error and does not submit when the amount is zero", async () => {
      const user = userEvent.setup();
      render(<TopUpModal {...baseProps} />);
      await user.type(getAmountInput(), "0");
      fireEvent.click(getConfirmButton());
      expect(screen.getByText("Amount must be greater than 0")).toBeInTheDocument();
      expect(baseProps.onConfirm).not.toHaveBeenCalled();
    });

    it("rejects more than 7 decimal places while typing", async () => {
      const user = userEvent.setup();
      render(<TopUpModal {...baseProps} />);
      await user.type(getAmountInput(), "1.123456789");
      expect(getAmountInput().value).toBe("1.1234567");
    });

    it("does not submit when more than 7 decimal places are present", () => {
      render(<TopUpModal {...baseProps} />);
      fireEvent.change(getAmountInput(), { target: { value: "1.1234567" } });
      expect(getAmountInput().value).toBe("1.1234567");
      fireEvent.change(getAmountInput(), { target: { value: "1.12345678" } });
      expect(getAmountInput().value).toBe("1.1234567");
    });

    it("accepts the maximum supported precision at the amount boundary", async () => {
      const user = userEvent.setup();
      render(<TopUpModal {...baseProps} />);
      await user.type(getAmountInput(), "1.1234567");

      fireEvent.click(getConfirmButton());

      await waitFor(() => {
        expect(baseProps.onConfirm).toHaveBeenCalledWith("stream-42", "1.1234567");
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("submits a valid amount and shows a success toast", async () => {
      const user = userEvent.setup();
      render(<TopUpModal {...baseProps} />);
      await user.type(getAmountInput(), "100.5");
      expect(screen.getByText(/600.50 USDC/)).toBeInTheDocument();
      fireEvent.click(getConfirmButton());
      await waitFor(() => {
        expect(baseProps.onConfirm).toHaveBeenCalledWith("stream-42", "100.5");
      });
      expect(transactionSuccessToast).toHaveBeenCalledWith("Successfully added 100.5 USDC to stream");
    });
  });

  describe("submission error handling", () => {
    it("shows toast.error and re-enables the form when onConfirm rejects", async () => {
      const user = userEvent.setup();
      baseProps.onConfirm.mockRejectedValueOnce(new Error("tx failed"));
      render(<TopUpModal {...baseProps} />);
      await user.type(getAmountInput(), "10");
      fireEvent.click(getConfirmButton());
      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith("Failed to top up stream. Please try again.");
      });
      expect(getConfirmButton()).toBeEnabled();
      expect(transactionSuccessToast).not.toHaveBeenCalled();
    });
  });

  describe("close-while-submitting guard", () => {
    it("blocks close button, cancel, backdrop click, and Escape while submitting", async () => {
      let resolveConfirm!: (value: void) => void;
      const pendingConfirm = vi.fn(
        () => new Promise<void>((res) => {
          resolveConfirm = res;
        }),
      );
      const user = userEvent.setup();
      render(<TopUpModal {...baseProps} onConfirm={pendingConfirm} />);
      await user.type(getAmountInput(), "10");
      fireEvent.click(getConfirmButton());

      expect(screen.getByRole("button", { name: /topping up/i })).toBeDisabled();

      const closeButton = screen.getByRole("button", { name: /close/i });
      expect(closeButton).toBeDisabled();
      fireEvent.click(closeButton);
      expect(baseProps.onClose).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
      expect(baseProps.onClose).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("dialog"));
      expect(baseProps.onClose).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(baseProps.onClose).not.toHaveBeenCalled();

      await act(async () => {
        resolveConfirm();
      });
    });
  });

  describe("runway presets (#1635)", () => {
    // 0.0001157 tokens/s is 9.99648 tokens a day.
    const rateProps = {
      ...baseProps,
      ratePerSecond: 0.0001157,
      withdrawn: 100,
      lastUpdateTime: Date.UTC(2027, 0, 1) / 1000,
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.UTC(2027, 0, 2)));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      [7, "69.97536"],
      [30, "299.8944"],
      [90, "899.6832"],
    ])("+%d Days fills the exact deposit for that runway", (days, expected) => {
      render(<TopUpModal {...rateProps} />);

      fireEvent.click(screen.getByRole("button", { name: new RegExp(`extend by ${days} days`, "i") }));

      expect(getAmountInput().value).toBe(expected);
      expect(screen.getByRole("button", { name: new RegExp(`extend by ${days} days`, "i") })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.getByText(`${days} days`)).toBeInTheDocument();
    });

    it("labels each preset with its amount for screen readers", () => {
      render(<TopUpModal {...rateProps} />);

      expect(screen.getByRole("button", { name: "Extend by 30 days (299.8944 USDC)" })).toHaveTextContent(
        "+30 Days",
      );
    });

    it("submits the preset amount", async () => {
      render(<TopUpModal {...rateProps} />);

      fireEvent.click(screen.getByRole("button", { name: /extend by 7 days/i }));
      fireEvent.click(getConfirmButton());

      await waitFor(() => expect(baseProps.onConfirm).toHaveBeenCalledWith("stream-42", "69.97536"));
    });

    it("shows the projected end date for an entered amount", () => {
      render(<TopUpModal {...rateProps} />);
      // 400 left (500 - 100) at 0.0001157/s from Jan 1 00:00 lasts 3,457,216s;
      // the 30-day preset adds 2,592,000s: Mar 12, 2027, 00:20:16 UTC.
      fireEvent.click(screen.getByRole("button", { name: /extend by 30 days/i }));

      expect(screen.getByTestId("topup-projected-end")).toHaveTextContent(
        "Projected end date: Mar 12, 2027, 00:20 UTC",
      );
    });

    it("also projects a typed amount, and hides the date when it is cleared", () => {
      render(<TopUpModal {...rateProps} />);

      fireEvent.change(getAmountInput(), { target: { value: "10" } });
      expect(screen.getByTestId("topup-projected-end")).toBeInTheDocument();

      fireEvent.change(getAmountInput(), { target: { value: "" } });
      expect(screen.queryByTestId("topup-projected-end")).not.toBeInTheDocument();
    });

    it("explains instead of projecting a date for a paused stream", () => {
      render(<TopUpModal {...rateProps} isPaused />);

      fireEvent.click(screen.getByRole("button", { name: /extend by 7 days/i }));

      expect(screen.queryByTestId("topup-projected-end")).not.toBeInTheDocument();
      expect(screen.getByText(/end date is set when the stream resumes/i)).toBeInTheDocument();
    });

    it("offers no presets without a known rate", () => {
      render(<TopUpModal {...baseProps} />);

      expect(screen.queryByRole("group", { name: /extend runway by/i })).not.toBeInTheDocument();
    });
  });
});
