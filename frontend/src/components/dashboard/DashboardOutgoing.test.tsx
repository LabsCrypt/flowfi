import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import type { Stream } from "@/lib/dashboard";

import { DashboardOutgoing } from "./DashboardOutgoing";

const makeStream = (overrides: Partial<Stream> = {}): Stream => ({
  id: "1",
  recipient: "GRECIPIENTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  amount: 100,
  token: "USDC",
  status: "Active",
  deposited: 100,
  withdrawn: 25,
  date: "2026-01-01",
  ratePerSecond: 0.001,
  lastUpdateTime: 0,
  isActive: true,
  ...overrides,
});

function renderOutgoing(streams: Stream[]) {
  const handlers = {
    onTopUp: vi.fn(),
    onCancel: vi.fn(),
    onShowDetails: vi.fn(),
    setShowWizard: vi.fn(),
  };
  render(<DashboardOutgoing outgoingStreams={streams} {...handlers} />);
  return handlers;
}

describe("DashboardOutgoing Details button", () => {
  it("calls onShowDetails with the row's stream when Details is clicked", async () => {
    const user = userEvent.setup();
    const first = makeStream({ id: "1", recipient: "GFIRST" });
    const second = makeStream({ id: "2", recipient: "GSECOND" });
    const handlers = renderOutgoing([first, second]);

    await user.click(
      screen.getByRole("button", { name: "View details for stream to GSECOND" }),
    );

    expect(handlers.onShowDetails).toHaveBeenCalledTimes(1);
    expect(handlers.onShowDetails).toHaveBeenCalledWith(second);
    expect(handlers.onTopUp).not.toHaveBeenCalled();
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });

  it("is a non-submitting button", () => {
    renderOutgoing([makeStream()]);
    const details = screen.getByRole("button", { name: /View details for stream/ });
    expect(details).toHaveAttribute("type", "button");
  });

  it("does not trigger details from the Add Funds or Cancel buttons", async () => {
    const user = userEvent.setup();
    const stream = makeStream();
    const handlers = renderOutgoing([stream]);

    await user.click(screen.getByRole("button", { name: "Add Funds" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(handlers.onTopUp).toHaveBeenCalledWith(stream);
    expect(handlers.onCancel).toHaveBeenCalledWith(stream);
    expect(handlers.onShowDetails).not.toHaveBeenCalled();
  });
});
