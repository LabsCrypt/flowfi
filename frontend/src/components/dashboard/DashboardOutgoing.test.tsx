import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DashboardOutgoing } from "./DashboardOutgoing";
import type { Stream } from "@/lib/dashboard";

const sampleStream: Stream = {
  id: "42",
  date: "2026-12-01",
  recipient: "GABCD1234",
  deposited: "100",
  withdrawn: "25",
  token: "USDC",
  status: "Active",
};

describe("DashboardOutgoing", () => {
  it("calls onShowDetails when the Details button is clicked", () => {
    const onShowDetails = vi.fn();
    render(
      <DashboardOutgoing
        outgoingStreams={[sampleStream]}
        onTopUp={vi.fn()}
        onCancel={vi.fn()}
        onShowDetails={onShowDetails}
        setShowWizard={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(onShowDetails).toHaveBeenCalledTimes(1);
    expect(onShowDetails).toHaveBeenCalledWith(sampleStream);
  });
});
