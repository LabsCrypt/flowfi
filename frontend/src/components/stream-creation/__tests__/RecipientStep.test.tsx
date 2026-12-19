import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { RecipientStep } from "../RecipientStep";
import { SELF_RECIPIENT_ERROR } from "@/lib/stream-validation";

const SENDER = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
const OTHER = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";

/** Renders the step controlled, as the wizard does. */
function renderStep(initial = "", props: Partial<React.ComponentProps<typeof RecipientStep>> = {}) {
  let value = initial;
  const onChange = vi.fn((next: string) => {
    value = next;
    rerender(<RecipientStep value={value} onChange={onChange} senderAddress={SENDER} {...props} />);
  });
  const { rerender } = render(
    <RecipientStep value={value} onChange={onChange} senderAddress={SENDER} {...props} />,
  );
  return { onChange, input: () => screen.getByLabelText("Stellar Public Key") };
}

describe("RecipientStep self-recipient check (#1632)", () => {
  it("shows the error immediately when the connected wallet's key is typed", () => {
    const { input } = renderStep();

    fireEvent.change(input(), { target: { value: SENDER } });

    expect(screen.getByRole("alert")).toHaveTextContent(SELF_RECIPIENT_ERROR);
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(input()).toHaveAttribute("aria-describedby", "recipient-error");
  });

  it("catches a pasted, whitespace-padded, lower-cased copy", () => {
    const { input } = renderStep();

    fireEvent.paste(input(), { clipboardData: { getData: () => `  ${SENDER.toLowerCase()}  ` } });

    expect(screen.getByRole("alert")).toHaveTextContent(SELF_RECIPIENT_ERROR);
  });

  it("puts the self-recipient error ahead of a stale error from the wizard", () => {
    renderStep(SENDER, { error: "Recipient address is required" });

    expect(screen.getByRole("alert")).toHaveTextContent(SELF_RECIPIENT_ERROR);
  });

  it("shows nothing for a different valid key", () => {
    const { input } = renderStep();

    fireEvent.change(input(), { target: { value: OTHER } });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not check without a connected wallet", () => {
    render(<RecipientStep value={SENDER} onChange={vi.fn()} />);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
