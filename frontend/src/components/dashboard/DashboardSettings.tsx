"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Check, Copy, LogOut, Settings as SettingsIcon, Trash2 } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { TOKEN_ADDRESSES } from "@/lib/soroban";
import { formatNetwork, shortenPublicKey, type WalletSession } from "@/lib/wallet";
import type { DurationUnit } from "@/lib/stream-validation";
import { useStreamForm } from "@/hooks/useStreamForm";

interface DashboardSettingsProps {
  session: WalletSession;
  onDisconnect: () => void;
}

const SUPPORTED_TOKENS = Object.keys(TOKEN_ADDRESSES);
const DURATION_UNITS: readonly DurationUnit[] = [
  "seconds",
  "minutes",
  "hours",
  "days",
  "weeks",
  "months",
];

type FeedbackMessage = {
  tone: "info" | "success" | "error";
  text: string;
};

export function DashboardSettings({ session, onDisconnect }: DashboardSettingsProps) {
  const {
    formData,
    updateFormData,
    allTemplates,
    customTemplates,
    selectedTemplateId,
    applyTemplate,
    saveCustomTemplate,
    deleteCustomTemplate,
  } = useStreamForm({
    initialData: {
      token: "USDC",
      amount: "1000",
      duration: "30",
      durationUnit: "days",
      descriptionTag: "",
    },
  });

  const [templateName, setTemplateName] = useState("");
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [copiedAddress, setCopiedAddress] = useState(false);

  const builtInTemplates = allTemplates.filter((template) => template.builtIn);

  const handleSaveTemplate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanedName = templateName.trim();
    const error = saveCustomTemplate(cleanedName);
    if (error) {
      setFeedback({ tone: "error", text: error });
      return;
    }
    setTemplateName("");
    setFeedback({
      tone: "success",
      text: `Saved template "${cleanedName}".`,
    });
  };

  const handleApplyTemplate = (templateId: string) => {
    const message = applyTemplate(templateId);
    if (message) {
      setFeedback({ tone: "info", text: message });
    }
  };

  const handleDeleteTemplate = (templateId: string, name: string) => {
    deleteCustomTemplate(templateId);
    setFeedback({
      tone: "info",
      text: `Deleted template "${name}".`,
    });
  };

  const handleCopyAddress = async () => {
    const ok = await copyToClipboard(session.publicKey, {
      successMessage: "Wallet address copied",
    });
    if (ok) {
      setCopiedAddress(true);
      setTimeout(() => setCopiedAddress(false), 1500);
    }
  };

  return (
    <div className="dashboard-content-stack mt-8">
      <section className="dashboard-panel dashboard-panel--stream-builder">
        <div className="dashboard-panel__header">
          <h3>Stream Templates</h3>
          <span>Save and reuse recurring configurations</span>
        </div>

        <div className="stream-template-manager">
          <h4>Template Library</h4>
          <p>
            Save recurring stream settings once, apply instantly, then
            override before submitting.
          </p>

          <form className="stream-template-editor" onSubmit={handleSaveTemplate}>
            <label className="sr-only" htmlFor="stream-template-name">
              Template name
            </label>
            <input
              id="stream-template-name"
              name="templateName"
              type="text"
              value={templateName}
              onChange={(e) => {
                setTemplateName(e.target.value);
                if (feedback?.tone === "error") setFeedback(null);
              }}
              placeholder="e.g. Monthly Contributor Payroll"
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor="stream-template-token" className="text-xs font-medium text-slate-600">
                  Token
                </label>
                <select
                  id="stream-template-token"
                  name="token"
                  value={formData.token}
                  onChange={(e) => updateFormData({ token: e.target.value })}
                  className="h-10 rounded-lg border border-slate-300/80 bg-white/90 px-3 text-sm text-slate-900"
                >
                  {SUPPORTED_TOKENS.map((symbol) => (
                    <option key={symbol} value={symbol}>
                      {symbol}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="stream-template-amount" className="text-xs font-medium text-slate-600">
                  Amount
                </label>
                <input
                  id="stream-template-amount"
                  name="amount"
                  type="text"
                  inputMode="decimal"
                  value={formData.amount}
                  onChange={(e) => updateFormData({ amount: e.target.value })}
                  placeholder="e.g. 5000"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="stream-template-duration" className="text-xs font-medium text-slate-600">
                  Duration
                </label>
                <input
                  id="stream-template-duration"
                  name="duration"
                  type="text"
                  inputMode="numeric"
                  value={formData.duration}
                  onChange={(e) => updateFormData({ duration: e.target.value })}
                  placeholder="e.g. 30"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="stream-template-duration-unit" className="text-xs font-medium text-slate-600">
                  Duration unit
                </label>
                <select
                  id="stream-template-duration-unit"
                  name="durationUnit"
                  value={formData.durationUnit}
                  onChange={(e) =>
                    updateFormData({ durationUnit: e.target.value as DurationUnit })
                  }
                  className="h-10 rounded-lg border border-slate-300/80 bg-white/90 px-3 text-sm text-slate-900"
                >
                  {DURATION_UNITS.map((unit) => (
                    <option key={unit} value={unit}>
                      {unit}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="stream-template-tag" className="text-xs font-medium text-slate-600">
                Description tag
              </label>
              <input
                id="stream-template-tag"
                name="descriptionTag"
                type="text"
                value={formData.descriptionTag ?? ""}
                onChange={(e) => updateFormData({ descriptionTag: e.target.value })}
                placeholder="e.g. payroll"
              />
            </div>

            <div className="stream-template-editor__actions">
              <button type="submit" className="secondary-button">
                Save Template
              </button>
            </div>
          </form>

          {feedback && (
            <p
              className="stream-form-message"
              data-tone={feedback.tone}
              role={feedback.tone === "error" ? "alert" : "status"}
            >
              {feedback.text}
            </p>
          )}

          {customTemplates.length === 0 ? (
            <div className="mini-empty-state">
              <p>No templates yet. Save your first stream setup.</p>
            </div>
          ) : (
            <ul className="stream-template-list" aria-label="Saved custom templates">
              {customTemplates.map((template) => (
                <li
                  key={template.id}
                  className="stream-template-item"
                  data-active={selectedTemplateId === template.id ? "true" : undefined}
                >
                  <div className="stream-template-item__meta">
                    <strong>{template.name}</strong>
                    <small>
                      {template.values.amount} {template.values.token} ·{" "}
                      {template.values.duration} {template.values.durationUnit ?? "days"}
                      {template.values.descriptionTag
                        ? ` · #${template.values.descriptionTag}`
                        : ""}
                    </small>
                  </div>
                  <div className="stream-template-item__actions">
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`Apply template ${template.name}`}
                      onClick={() => handleApplyTemplate(template.id)}
                    >
                      Apply
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`Delete template ${template.name}`}
                      onClick={() => handleDeleteTemplate(template.id, template.name)}
                    >
                      <Trash2 className="h-3.5 w-3.5 inline mr-1" aria-hidden="true" />
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="pt-2 border-t border-slate-200/60">
            <h4>Built-in Presets</h4>
            <ul className="stream-template-list mt-2" aria-label="Built-in stream presets">
              {builtInTemplates.map((template) => (
                <li
                  key={template.id}
                  className="stream-template-item"
                  data-active={selectedTemplateId === template.id ? "true" : undefined}
                >
                  <div className="stream-template-item__meta">
                    <strong>{template.name}</strong>
                    <small>{template.description}</small>
                  </div>
                  <div className="stream-template-item__actions">
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`Apply preset ${template.name}`}
                      onClick={() => handleApplyTemplate(template.id)}
                    >
                      Apply
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="dashboard-panel">
        <div className="dashboard-panel__header">
          <h3>Wallet &amp; Account</h3>
          <span>Connected session details and app preferences</span>
        </div>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <p className="text-sm font-semibold">{session.walletName}</p>
              <p className="text-xs font-mono opacity-80" title={session.publicKey}>
                {shortenPublicKey(session.publicKey)}
              </p>
            </div>
            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border border-current/20">
              {formatNetwork(session.network)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="secondary-button inline-flex items-center gap-1.5"
              onClick={() => void handleCopyAddress()}
            >
              {copiedAddress ? (
                <Check className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
              {copiedAddress ? "Copied" : "Copy Address"}
            </button>

            <Link
              href="/settings"
              className="secondary-button inline-flex items-center gap-1.5"
            >
              <SettingsIcon className="h-4 w-4" aria-hidden="true" />
              App Preferences
            </Link>

            <button
              type="button"
              className="secondary-button inline-flex items-center gap-1.5 text-red-500"
              onClick={onDisconnect}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              Disconnect Wallet
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
