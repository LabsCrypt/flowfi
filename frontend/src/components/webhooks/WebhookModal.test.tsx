import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { WebhookModal } from "./WebhookModal";

const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock("react-hot-toast", () => ({
  default: { success: (...a: unknown[]) => toastSuccess(...a), error: (...a: unknown[]) => toastError(...a) },
}));

const USER = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";

describe("WebhookModal submission", () => {
  beforeEach(() => {
    toastError.mockClear();
    toastSuccess.mockClear();
  });

  it("submits the typed endpoint and the selected event types", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/https endpoint/i), {
      target: { value: "https://api.example.com/hook" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save webhook/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0]![0];
    expect(payload.targetUrl).toBe("https://api.example.com/hook");
    expect(payload.eventTypes.length).toBeGreaterThan(0);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows an error toast and stays open when the save is rejected", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("network down"));
    const onClose = vi.fn();
    render(<WebhookModal userAddress={USER} onClose={onClose} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/https endpoint/i), {
      target: { value: "https://api.example.com/hook" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save webhook/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to save webhook"));
    expect(onClose).not.toHaveBeenCalled();
    // The button is usable again rather than stuck on "Saving...".
    expect(screen.getByRole("button", { name: /save webhook/i })).toBeEnabled();
  });

  it("refuses to submit a non-HTTPS endpoint", async () => {
    const onSave = vi.fn();
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/https endpoint/i), {
      target: { value: "http://insecure.example.com/hook" },
    });

    expect(screen.getByRole("alert")).toHaveTextContent(/must use https/i);
    expect(screen.getByRole("button", { name: /save webhook/i })).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("WebhookModal URL validation (#1634)", () => {
  const input = () => screen.getByLabelText(/https endpoint/i);
  const save = () => screen.getByRole("button", { name: /save webhook/i });
  const typeUrl = (value: string) => fireEvent.change(input(), { target: { value } });

  it.each([
    ["not a URL", "api.example.com/hook", /enter a full url/i],
    ["plain http", "http://api.example.com/hook", /must use https/i],
    ["another scheme", "ftp://api.example.com/hook", /must start with https/i],
    ["embedded credentials", "https://user:pass@api.example.com/hook", /remove the username or password/i],
    ["spaces", "https://api.example.com/my hook", /must not contain spaces/i],
    ["only the scheme", "https://", /enter a full url/i],
  ])("rejects %s with an inline error and a disabled Save", (_label, value, message) => {
    const onSave = vi.fn();
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={onSave} />);

    typeUrl(value);

    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(input()).toHaveAttribute("aria-describedby", "webhook-url-error");
    expect(save()).toBeDisabled();
    fireEvent.click(save());
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([
    "https://api.example.com/flowfi",
    "https://hooks.example.com:8443/path?x=1",
    "http://localhost:4000/hook",
    "http://127.0.0.1:4000/hook",
    "http://[::1]:4000/hook",
  ])("accepts %s outside production", async (value) => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={onSave} />);

    typeUrl(value);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input()).toHaveAttribute("aria-invalid", "false");
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ targetUrl: value })));
  });

  it("shows no error for an empty field but keeps Save disabled", () => {
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={vi.fn()} />);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Must use https://.")).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it("clears the error once the URL is corrected", () => {
    render(<WebhookModal userAddress={USER} onClose={vi.fn()} onSave={vi.fn()} />);

    typeUrl("http://api.example.com/hook");
    expect(save()).toBeDisabled();
    typeUrl("https://api.example.com/hook");

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(save()).toBeEnabled();
  });
});
