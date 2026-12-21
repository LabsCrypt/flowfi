import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DashboardSettings } from "./DashboardSettings";
import type { WalletSession } from "@/lib/wallet";

const session: WalletSession = {
  walletId: "freighter",
  walletName: "Freighter",
  publicKey: "GABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQRSTUVWXYZABC",
  connectedAt: "2026-11-21T00:00:00.000Z",
  network: "testnet",
  mocked: false,
};

function renderSettings(onDisconnect = vi.fn()) {
  return {
    onDisconnect,
    ...render(<DashboardSettings session={session} onDisconnect={onDisconnect} />),
  };
}

describe("DashboardSettings form labeling (#632)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("associates the template name input with a label via id + htmlFor", () => {
    const { container } = renderSettings();

    const input = screen.getByLabelText("Template name");
    expect(input).toBeInTheDocument();
    expect(input.tagName).toBe("INPUT");
    expect(input).toHaveAttribute("id", "stream-template-name");

    const label = container.querySelector<HTMLLabelElement>(
      'label[for="stream-template-name"]',
    );
    expect(label).not.toBeNull();
    expect(label?.textContent?.trim()).toBe("Template name");
  });

  it("keeps the label visually hidden so the layout is unchanged", () => {
    const { container } = renderSettings();

    const label = container.querySelector('label[for="stream-template-name"]');
    expect(label?.getAttribute("class")).toContain("sr-only");
  });

  it("gives every form control an id and a programmatic label", () => {
    const { container } = renderSettings();

    const controls = container.querySelectorAll<HTMLElement>(
      "input, textarea, select",
    );
    expect(controls.length).toBeGreaterThan(0);

    for (const control of controls) {
      expect(control.id, `${control.tagName} is missing an id`).not.toBe("");
      expect(
        container.querySelector(`label[for="${CSS.escape(control.id)}"]`),
        `${control.id} has no label targeting it`,
      ).not.toBeNull();
    }

    // Each control must resolve through its accessible name, not just markup.
    expect(screen.getAllByLabelText("Template name")).toHaveLength(1);
  });
});

describe("DashboardSettings template manager and account actions (#2117)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("saves, applies, and deletes custom templates using useStreamForm", async () => {
    renderSettings();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const saveButton = screen.getByRole("button", { name: "Save Template" });
    expect(saveButton).not.toBeDisabled();

    // Submitting without a name surfaces validation feedback
    fireEvent.click(saveButton);
    expect(screen.getByRole("alert")).toHaveTextContent(/Enter a template name/i);

    // Fill out template details and save
    fireEvent.change(screen.getByLabelText("Template name"), {
      target: { value: "Monthly Contributor Payroll" },
    });
    fireEvent.change(screen.getByLabelText("Token"), {
      target: { value: "XLM" },
    });
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "2500" },
    });
    fireEvent.change(screen.getByLabelText("Duration"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByLabelText("Duration unit"), {
      target: { value: "months" },
    });
    fireEvent.change(screen.getByLabelText("Description tag"), {
      target: { value: "payroll" },
    });

    fireEvent.click(saveButton);

    expect(screen.getByRole("status")).toHaveTextContent(
      'Saved template "Monthly Contributor Payroll".',
    );
    expect(screen.getByText("Monthly Contributor Payroll")).toBeInTheDocument();
    expect(
      screen.queryByText(/No templates yet/i),
    ).not.toBeInTheDocument();

    // Modify amount, then apply the saved template to restore its values
    fireEvent.change(screen.getByLabelText("Amount"), {
      target: { value: "999" },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Apply template Monthly Contributor Payroll",
      }),
    );
    expect(screen.getByLabelText("Amount")).toHaveValue("2500");
    expect(screen.getByLabelText("Token")).toHaveValue("XLM");

    // Delete the custom template
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete template Monthly Contributor Payroll",
      }),
    );
    expect(
      screen.queryByText("Monthly Contributor Payroll"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/No templates yet/i)).toBeInTheDocument();
  });

  it("renders connected wallet details from session and wires onDisconnect", () => {
    const { onDisconnect } = renderSettings();

    expect(screen.getByText("Freighter")).toBeInTheDocument();
    expect(screen.getByText(/Testnet/i)).toBeInTheDocument();
    expect(screen.getByTitle(session.publicKey)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /App Preferences/i })).toHaveAttribute(
      "href",
      "/settings",
    );

    fireEvent.click(screen.getByRole("button", { name: /Disconnect Wallet/i }));
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
});
