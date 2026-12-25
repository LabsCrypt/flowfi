"use client";

/**
 * TopUpModal.tsx 
 *
 * Replaces the prompt() / alert() in dashboard-view.tsx handleTopUp.
 * Collects an amount, shows a confirmation summary, and calls onConfirm.
 */

import React, { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { hasValidPrecision, validateAmountInput } from "@/utils/amount";
import { useModalDialog } from "@/hooks/useModalDialog";
import toast from "react-hot-toast";
import { transactionSuccessToast } from "@/lib/transaction-feedback";
import {
  formatEndDate,
  projectedEndTime,
  runwayAmount,
  RUNWAY_PRESET_DAYS,
  SECONDS_PER_DAY,
} from "@/lib/topup-runway";

interface TopUpModalProps {
  streamId: string;
  token: string;
  currentDeposited: number;
  /** Tokens streamed per second; enables the runway presets and end date. */
  ratePerSecond?: number;
  /** Tokens already withdrawn, for the projected end date. */
  withdrawn?: number;
  /** Unix seconds of the stream's last settlement, for the projected end date. */
  lastUpdateTime?: number;
  /** A paused stream has no end date to project: it is frozen until resumed. */
  isPaused?: boolean;
  onConfirm: (streamId: string, amount: string) => Promise<void>;
  onClose: () => void;
}

export const TopUpModal: React.FC<TopUpModalProps> = ({
  streamId,
  token,
  currentDeposited,
  ratePerSecond,
  withdrawn = 0,
  lastUpdateTime,
  isPaused = false,
  onConfirm,
  onClose,
}) => {
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // "Now" for the projected end date, read once when the modal opens: render
  // must stay pure, and a top-up dialog is only open for moments.
  const [openedAtSeconds] = useState(() => Math.floor(Date.now() / 1000));

  const dialogRef = useModalDialog({
    onClose,
    isCloseDisabled: isSubmitting,
    initialFocusRef: inputRef,
  });

  // Token decimals - using 7 as default (Stellar standard)
  const TOKEN_DECIMALS = 7;

  const validate = (): boolean => {
    const validationError = validateAmountInput(amount, TOKEN_DECIMALS);
    if (validationError) {
      setError(validationError);
      return false;
    }
    if (!hasValidPrecision(amount, 7)) {
      setError("Amount exceeds maximum precision (7 decimal places).");
      return false;
    }
    setError(null);
    return true;
  };

  const handleConfirm = async () => {
    if (!validate()) return;
    setIsSubmitting(true);
    try {
      await onConfirm(streamId, amount);
      transactionSuccessToast(`Successfully added ${amount} ${token} to stream`);
    } catch {
      toast.error("Failed to top up stream. Please try again.");
      setIsSubmitting(false);
    }
  };

  const parsedAmount = parseFloat(amount);
  const newTotal = !isNaN(parsedAmount) && parsedAmount > 0
    ? currentDeposited + parsedAmount
    : null;

  // Runway presets need the stream's rate; without it they are not offered.
  const hasRate = ratePerSecond !== undefined && ratePerSecond > 0;
  const addedDays = hasRate && newTotal !== null ? parsedAmount / ratePerSecond / SECONDS_PER_DAY : null;
  const projectedEnd =
    hasRate && newTotal !== null && !isPaused && lastUpdateTime !== undefined
      ? projectedEndTime(
          { deposited: currentDeposited, withdrawn, ratePerSecond, lastUpdateTime },
          parsedAmount,
          openedAtSeconds,
        )
      : null;

  const applyPreset = (days: number) => {
    const preset = hasRate ? runwayAmount(ratePerSecond, days) : null;
    if (preset === null) return;
    setAmount(preset);
    setError(null);
    inputRef.current?.focus();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="topup-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="glass-card relative w-full max-w-md mx-4 rounded-2xl border border-glass-border p-8"
      >
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <h2 id="topup-modal-title" className="text-xl font-bold">Top Up Stream</h2>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="text-slate-400 hover:text-foreground transition-colors disabled:opacity-50"
            aria-label="Close"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Stream info */}
        <div className="mb-6 p-3 rounded-lg bg-white/5 border border-glass-border text-sm">
          <p className="text-slate-400">
            Stream <code className="text-accent font-mono text-xs">{streamId}</code>
          </p>
          <p className="text-slate-300 mt-1">
            Current balance: <strong className="text-foreground">{currentDeposited} {token}</strong>
          </p>
        </div>

        {/* Amount input */}
        <div className="mb-4">
          <label htmlFor="topup-amount" className="block text-sm font-medium mb-2 text-foreground">
            Amount to add ({token})
          </label>
          <div className="relative">
            <input
              ref={inputRef}
              id="topup-amount"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => {
                const newValue = e.target.value;
                // Only allow valid number characters and check precision
                if (newValue === '' || /^\d*\.?\d*$/.test(newValue)) {
                  if (hasValidPrecision(newValue, TOKEN_DECIMALS)) {
                    setAmount(newValue);
                    if (error) setError(null);
                  }
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleConfirm();
              }}
              placeholder="0.00"
              disabled={isSubmitting}
              className={`w-full px-4 py-3 rounded-lg bg-glass border ${
                error
                  ? "border-red-500 focus:border-red-500"
                  : "border-glass-border focus:border-accent"
              } focus:outline-none focus:ring-2 focus:ring-accent/50 transition-colors text-foreground placeholder-slate-500 disabled:opacity-50`}
              aria-invalid={!!error}
              aria-describedby={error ? "topup-error" : undefined}
            />
            <span className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 font-medium text-sm pointer-events-none">
              {token}
            </span>
          </div>

          {hasRate && (
            <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Extend runway by">
              {RUNWAY_PRESET_DAYS.map((days) => {
                const presetAmount = runwayAmount(ratePerSecond, days);
                const selected = presetAmount !== null && presetAmount === amount;
                return (
                  <button
                    key={days}
                    type="button"
                    onClick={() => applyPreset(days)}
                    disabled={isSubmitting || presetAmount === null}
                    aria-pressed={selected}
                    aria-label={`Extend by ${days} days (${presetAmount} ${token})`}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                      selected
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-glass-border text-slate-300 hover:border-accent hover:text-foreground"
                    }`}
                  >
                    +{days} Days
                  </button>
                );
              })}
            </div>
          )}

          {error && (
            <p id="topup-error" className="mt-2 text-sm text-red-400 flex items-center gap-1" role="alert">
              <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {error}
            </p>
          )}
        </div>

        {/* Preview */}
        {newTotal !== null && (
          <div className="mb-6 p-3 rounded-lg bg-accent/5 border border-accent/20 text-sm">
            <p className="text-slate-300">
              New total:{" "}
              <strong className="text-accent">
                {newTotal.toFixed(2)} {token}
              </strong>
            </p>
            {addedDays !== null && (
              <p className="mt-1 text-slate-400">
                Adds{" "}
                <strong className="text-foreground">
                  {addedDays.toLocaleString("en-US", { maximumFractionDigits: 1 })} days
                </strong>{" "}
                of runway
              </p>
            )}
            {projectedEnd !== null && (
              <p className="mt-1 text-slate-300" data-testid="topup-projected-end">
                Projected end date:{" "}
                <strong className="text-foreground">{formatEndDate(projectedEnd)}</strong>
              </p>
            )}
            {hasRate && isPaused && (
              <p className="mt-1 text-slate-400">The end date is set when the stream resumes.</p>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="flex justify-end gap-3">
          <Button variant="outline" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button onClick={() => void handleConfirm()} loading={isSubmitting} glow>
            {isSubmitting ? "Topping up…" : "Confirm Top Up"}
          </Button>
        </div>
      </div>
    </div>
  );
};
