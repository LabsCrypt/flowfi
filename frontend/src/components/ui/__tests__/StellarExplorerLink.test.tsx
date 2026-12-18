import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { StellarExplorerLink } from "../StellarExplorerLink";

// Mutable network state shared with the hoisted module mock, so the mainnet
// and sandbox cases can be exercised without re-mocking the module.
const networkState = vi.hoisted(() => ({
  explorerUrl: "https://stellar.expert/explorer/testnet",
}));

// Only `useNetwork` is needed for a URL unit test; a real provider is not.
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: { explorerUrl: networkState.explorerUrl } }),
}));

describe("StellarExplorerLink", () => {
  beforeEach(() => {
    networkState.explorerUrl = "https://stellar.expert/explorer/testnet";
  });

  it("generates correct Testnet URL", () => {
    render(<StellarExplorerLink type="tx" id="abc123hash" />);

    const link = screen.getByRole("link");
    expect(link).toHaveAttribute(
      "href",
      "https://stellar.expert/explorer/testnet/tx/abc123hash"
    );
  });

  it("generates correct Mainnet URL when network is mainnet", () => {
    networkState.explorerUrl = "https://stellar.expert/explorer/public";

    render(<StellarExplorerLink type="account" id="GABC123" />);

    const link = screen.getByRole("link");
    expect(link).toHaveAttribute(
      "href",
      "https://stellar.expert/explorer/public/account/GABC123"
    );
  });

  it("generates correct Sandbox URL when network is sandbox", () => {
    networkState.explorerUrl = "http://localhost:8000";

    render(<StellarExplorerLink type="tx" id="abc123hash" />);

    const link = screen.getByRole("link");
    expect(link).toHaveAttribute(
      "href",
      "http://localhost:8000/tx/abc123hash"
    );
  });

  it("truncates long hashes by default", () => {
    render(
      <StellarExplorerLink type="tx" id="abcdefghijklmnopqrstuvwxyz123456" />
    );

    expect(screen.getByText(/abcdef\.\.\.123456/)).toBeInTheDocument();
  });

  it("shows full hash when truncate is false", () => {
    const fullHash = "abcdefghijklmnopqrstuvwxyz123456";
    render(<StellarExplorerLink type="tx" id={fullHash} truncate={false} />);

    expect(screen.getByText(fullHash)).toBeInTheDocument();
  });
});
