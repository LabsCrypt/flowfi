import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/context/wallet-context", () => ({ useWallet: () => ({ session: null }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/transaction-feedback", () => ({ transactionSuccessToast: vi.fn() }));
vi.mock("@/lib/soroban", () => ({
  createStream: vi.fn(),
  toBaseUnits: vi.fn(),
  toSorobanErrorMessage: vi.fn(),
  getTokenAddress: vi.fn(),
}));

import toast from "react-hot-toast";
import { BatchStreamWizard } from "../BatchStreamWizard";
import { generateSampleCSV } from "@/lib/csv-parser";

describe("BatchStreamWizard sample CSV (#1637)", () => {
  let blobs: Blob[];
  let clicked: HTMLAnchorElement[];

  beforeEach(() => {
    vi.clearAllMocks();
    blobs = [];
    clicked = [];
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn((blob: Blob) => {
        blobs.push(blob);
        return "blob:flowfi-sample";
      }),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("downloads flowfi-batch-template.csv containing the sample", async () => {
    vi.useFakeTimers();
    render(<BatchStreamWizard token="USDC" onTokenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Download Sample CSV" }));

    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.download).toBe("flowfi-batch-template.csv");
    expect(clicked[0]!.href).toBe("blob:flowfi-sample");
    // The temporary link is removed again.
    expect(document.querySelector('a[download="flowfi-batch-template.csv"]')).toBeNull();
    expect(blobs[0]!.type).toBe("text/csv;charset=utf-8");
    expect(await blobs[0]!.text()).toBe(generateSampleCSV());
    expect(toast.success).toHaveBeenCalledWith("Sample CSV downloaded");

    // The object URL is released after the click, not before it.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    act(() => {
      vi.runAllTimers();
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:flowfi-sample");
    vi.useRealTimers();
  });

  it("sits outside the upload dropzone, so clicking it does not open the file picker", () => {
    render(<BatchStreamWizard token="USDC" onTokenChange={vi.fn()} />);
    const dropzone = screen.getByRole("button", { name: "Upload CSV file" });
    const download = screen.getByRole("button", { name: "Download Sample CSV" });

    expect(dropzone.contains(download)).toBe(false);
    expect(download).toHaveAccessibleDescription("Not sure about the format?");
  });

  it("accepts the downloaded sample when it is uploaded again", async () => {
    render(<BatchStreamWizard token="USDC" onTokenChange={vi.fn()} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([generateSampleCSV()], "flowfi-batch-template.csv", { type: "text/csv" });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByText(/Parsed 2 rows/)).toBeInTheDocument());
    expect(screen.getByText("2 valid")).toBeInTheDocument();
    expect(screen.queryByText(/invalid/)).not.toBeInTheDocument();
  });

  it("lists the optional columns next to the required ones", () => {
    render(<BatchStreamWizard token="USDC" onTokenChange={vi.fn()} />);

    expect(
      screen.getByText("Required columns: recipient, amount, duration_seconds. Optional: cliff_seconds, memo"),
    ).toBeInTheDocument();
  });
});
