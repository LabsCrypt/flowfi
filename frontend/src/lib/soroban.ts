import type { xdr } from "@stellar/stellar-sdk";
import type { WalletSession } from "@/lib/wallet";
import { getNetworkConfig, type NetworkId } from "@/lib/stellar-config";
import { loadStellarSdk, type RpcErrorShape } from "@/lib/stellar-sdk";
import {
  assessMultisigRouting,
  type MultisigRoutingResult,
} from "@/lib/stellar-multisig";

function activeNetworkConfig() {
  const stored = typeof window === "undefined" ? null : window.localStorage.getItem("flowfi.network");
  const id: NetworkId = stored === "mainnet" || stored === "futurenet" || stored === "sandbox" ? stored : "testnet";
  return getNetworkConfig(id);
}

export interface CreateStreamParams {
  recipient: string;
  tokenAddress: string;
  amount: bigint;
  durationSeconds: bigint;
}

export interface TopUpParams {
  streamId: bigint;
  amount: bigint;
}

export interface CancelParams {
  streamId: bigint;
}

export interface WithdrawParams {
  streamId: bigint;
}

export interface BatchWithdrawParams {
  streamIds: bigint[];
}

export interface PauseParams {
  streamId: bigint;
}

export interface ResumeParams {
  streamId: bigint;
}

export interface SorobanResult {
  success: true;
  txHash: string;
}

export class SorobanCallError extends Error {
  constructor(
    message: string,
    public readonly code?:
      | "InvalidAmount"
      | "StreamNotFound"
      | "Unauthorized"
      | "StreamInactive"
      | "AlreadyInitialized"
      | "NotAdmin"
      | "InvalidFeeRate"
      | "NotInitialized"
      | "WalletRejected"
      | "NetworkError"
      | "ContractNotFound"
      | "MultisigRequired"
      | "Unknown",
  ) {
    super(message);
    this.name = "SorobanCallError";
  }
}

/**
 * Thrown when a signed envelope is below the account's required signing weight
 * (issue #1471). Broadcasting it would surface a raw `tx_bad_auth` error, so the
 * caller should hand the `signedXdr` to the multisig proposal flow instead.
 */
export class MultisigRequiredError extends SorobanCallError {
  constructor(
    message: string,
    public readonly signedXdr: string,
    public readonly routing: MultisigRoutingResult,
  ) {
    super(message, "MultisigRequired");
    this.name = "MultisigRequiredError";
  }
}

const CONTRACT_NOT_FOUND_PATTERN =
  /(contract.*(not exist|not found|does not exist))|(missingvalue)|(no contract (code|instance) for)/i;

/**
 * Detects the specific Soroban RPC response shape that indicates there is no
 * contract deployed at the configured address, as opposed to a generic
 * simulation/network failure.
 */
function isContractNotFoundError(simResult: RpcErrorShape): boolean {
  const message =
    typeof simResult.error === "string"
      ? simResult.error
      : (simResult.error?.message ?? "");
  return CONTRACT_NOT_FOUND_PATTERN.test(message);
}

function contractNotFoundError(contractAddress: string): SorobanCallError {
  return new SorobanCallError(
    `No contract is deployed at address ${contractAddress} on this network. Check that NEXT_PUBLIC_STREAM_CONTRACT_ID (or the relevant token address) is configured correctly for this environment.`,
    "ContractNotFound",
  );
}

export type DurationUnit = "seconds" | "minutes" | "hours" | "days" | "weeks" | "months";

export const SECONDS_PER_UNIT: Record<DurationUnit, bigint> = {
  seconds: BigInt(1),
  minutes: BigInt(60),
  hours:   BigInt(3600),
  days:    BigInt(86400),
  weeks:   BigInt(604800),
  months:  BigInt(2592000),
};

interface ParsedDecimal {
  whole: bigint;
  fraction: string;
}

/**
 * Parses a positive decimal string without IEEE-754 floating point (#2022).
 * Accepts plain decimal notation such as "12", "12.5", "12." or ".5".
 */
function parsePositiveDecimal(value: string, label: string): ParsedDecimal {
  const trimmed = value.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
    throw new SorobanCallError(`${label} must be a positive number.`, "InvalidAmount");
  }
  const [wholeRaw = "0", fractionRaw = ""] = trimmed.split(".");
  const whole = BigInt(wholeRaw || "0");
  const fraction = fractionRaw.replace(/0+$/, "");
  if (whole <= 0n && fraction.length === 0) {
    throw new SorobanCallError(`${label} must be a positive number.`, "InvalidAmount");
  }
  return { whole, fraction };
}

export function toDurationSeconds(value: string, unit: DurationUnit): bigint {
  const { whole, fraction } = parsePositiveDecimal(value, "Duration");
  const perUnit = SECONDS_PER_UNIT[unit];
  const scale = 10n ** BigInt(fraction.length);
  const numerator = (whole * scale + BigInt(fraction || "0")) * perUnit;
  const quotient = numerator / scale;
  const remainder = numerator % scale;
  return remainder * 2n >= scale ? quotient + 1n : quotient;
}

export function toBaseUnits(value: string, decimals = 7): bigint {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new SorobanCallError("Amount must be a positive number.", "InvalidAmount");
  }
  const { whole, fraction } = parsePositiveDecimal(value, "Amount");
  const scale = 10n ** BigInt(decimals);

  if (fraction.length <= decimals) {
    const fractionValue = BigInt(fraction.padEnd(decimals, "0") || "0");
    return whole * scale + fractionValue;
  }

  // More fractional digits than the token supports: round half-up using
  // string digits, never floating point.
  const kept = fraction.slice(0, decimals);
  const nextDigit = fraction.charCodeAt(decimals) - 48;
  const fractionValue = BigInt(kept.padEnd(decimals, "0") || "0");
  const base = whole * scale + fractionValue;
  return nextDigit >= 5 ? base + 1n : base;
}

export function fromBaseUnits(value: bigint | string, decimals = 7): string {
  const units = typeof value === "bigint" ? value : BigInt(value);
  const divisor = BigInt(10) ** BigInt(decimals);
  const whole = units / divisor;
  const fraction = (units % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");

  return fraction.length > 0 ? `${whole}.${fraction}` : whole.toString();
}

export const TOKEN_ADDRESSES = {
  USDC: process.env.NEXT_PUBLIC_USDC_ADDRESS  ?? "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  XLM:  process.env.NEXT_PUBLIC_XLM_ADDRESS   ?? "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCN",
  EURC: process.env.NEXT_PUBLIC_EURC_ADDRESS  ?? "CCWAMYJME4YOIUNAKVYEBYOG5I65QMKEX2NMN4OJAPXRPIF24ONPSHY",
} as const;

export function getTokenAddress(symbol: string): string {
  const address = (TOKEN_ADDRESSES as Record<string, string>)[symbol.toUpperCase()];
  if (!address) {
    throw new SorobanCallError(`Unsupported token: ${symbol}`, "Unknown");
  }
  return address;
}

export async function fetchTokenBalance(
  publicKey: string,
  tokenSymbol: string,
): Promise<bigint> {
  const { Address, Contract, TransactionBuilder, BASE_FEE, scValToNative, rpc } =
    await loadStellarSdk();

  const tokenAddress = getTokenAddress(tokenSymbol);
  const config = activeNetworkConfig();
  const server = new rpc.Server(config.rpcUrl, { allowHttp: config.id === "sandbox" });
  const account = await server.getAccount(publicKey);
  const tokenContract = new Contract(tokenAddress);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.passphrase,
  })
    .addOperation(tokenContract.call("balance", new Address(publicKey).toScVal()))
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simResult)) {
    if (isContractNotFoundError(simResult)) {
      throw contractNotFoundError(tokenAddress);
    }
    throw new SorobanCallError(`Failed to fetch token balance: ${simResult.error}`, "NetworkError");
  }

  const rawResult = simResult.result?.retval;
  if (!rawResult) {
    throw new SorobanCallError("Token balance query returned no value.", "NetworkError");
  }

  const nativeValue = scValToNative(rawResult);
  if (typeof nativeValue === "bigint") {
    return nativeValue;
  }
  if (typeof nativeValue === "number") {
    return BigInt(Math.trunc(nativeValue));
  }
  if (typeof nativeValue === "string") {
    return BigInt(nativeValue);
  }

  throw new SorobanCallError("Token balance query returned an invalid value.", "NetworkError");
}

export async function fetchTokenBalanceDisplay(
  publicKey: string,
  tokenSymbol: string,
  decimals = 7,
): Promise<string> {
  const rawBalance = await fetchTokenBalance(publicKey, tokenSymbol);
  return fromBaseUnits(rawBalance, decimals);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}



async function freighterCall(
  publicKey: string,
  method: string,
  args: xdr.ScVal[],
): Promise<SorobanResult> {
  const sdk = await loadStellarSdk();
  const { Contract, TransactionBuilder, BASE_FEE, rpc } = sdk;

  const { signTransaction } = await import("@stellar/freighter-api");

  const config = activeNetworkConfig();
  const server = new rpc.Server(config.rpcUrl, { allowHttp: config.id === "sandbox" });
  const account = await server.getAccount(publicKey);
  const contract = new Contract(config.contractId);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simResult)) {
    if (isContractNotFoundError(simResult)) {
      throw contractNotFoundError(config.contractId);
    }
    throw new SorobanCallError(`Simulation failed: ${simResult.error}`, "NetworkError");
  }

  const preparedTx = rpc.assembleTransaction(tx, simResult).build();

  const { signedTxXdr, error: signError } = await signTransaction(
    preparedTx.toXDR(),
    { networkPassphrase: config.passphrase },
  );

  if (signError) {
    const msg = typeof signError === "string" ? signError : (signError as Error).message;
    if (/reject|cancel|denied/i.test(msg)) {
      throw new SorobanCallError("Transaction was rejected in wallet.", "WalletRejected");
    }
    throw new SorobanCallError(msg, "Unknown");
  }

  // Issue #1471: if the wallet's single signature is below the account's high
  // threshold, broadcasting here fails with a cryptic `tx_bad_auth`. Detect
  // that up-front and route the partial envelope into the co-signing flow.
  const routing = await assessMultisigRouting({
    publicKey,
    signedXdr: signedTxXdr,
    networkPassphrase: config.passphrase,
    networkId: config.id,
  });
  if (routing?.needsProposal) {
    throw new MultisigRequiredError(
      "This multisig account needs more signatures before the transaction can be broadcast.",
      signedTxXdr,
      routing,
    );
  }

  const signedTx = TransactionBuilder.fromXDR(signedTxXdr, config.passphrase);
  const sendResult = await server.sendTransaction(signedTx);

  if (sendResult.status === "ERROR") {
    throw new SorobanCallError(
      `Transaction failed: ${sendResult.errorResult?.toXDR?.("base64") ?? "unknown error"}`,
      "NetworkError",
    );
  }

  const txHash = sendResult.hash;
  const { SUCCESS, FAILED } = rpc.Api.GetTransactionStatus;

  for (let i = 0; i < 20; i++) {
    await wait(1000);
    const status = await server.getTransaction(txHash);
    if (status.status === SUCCESS) return { success: true, txHash };
    if (status.status === FAILED) {
      throw new SorobanCallError("Transaction failed on-chain.", "NetworkError");
    }
  }

  throw new SorobanCallError("Transaction confirmation timed out.", "NetworkError");
}

export function toSorobanErrorMessage(error: unknown): string {
  if (error instanceof SorobanCallError) return error.message;
  if (error instanceof Error) {
    const msg = error.message;
    if (/reject|cancel|denied/i.test(msg)) return "Transaction was rejected in your wallet.";
    if (/timeout/i.test(msg)) return "Transaction timed out. The network may be congested — please try again.";
    if (/insufficient/i.test(msg)) return "Insufficient balance to complete this transaction.";
    if (/simulation/i.test(msg)) return "Contract simulation failed. Check your inputs and try again.";
    return msg;
  }
  return "An unexpected error occurred. Please try again.";
}

export async function createStream(
  session: WalletSession,
  params: CreateStreamParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "create_stream", [
    new Address(session.publicKey).toScVal(),
    new Address(params.recipient).toScVal(),
    new Address(params.tokenAddress).toScVal(),
    nativeToScVal(params.amount, { type: "i128" }),
    nativeToScVal(params.durationSeconds, { type: "u64" }),
  ]);
}

export async function topUpStream(
  session: WalletSession,
  params: TopUpParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "top_up_stream", [
    new Address(session.publicKey).toScVal(),
    nativeToScVal(params.streamId, { type: "u64" }),
    nativeToScVal(params.amount, { type: "i128" }),
  ]);
}

export async function cancelStream(
  session: WalletSession,
  params: CancelParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "cancel_stream", [
    new Address(session.publicKey).toScVal(),
    nativeToScVal(params.streamId, { type: "u64" }),
  ]);
}

export async function withdrawFromStream(
  session: WalletSession,
  params: WithdrawParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "withdraw", [
    new Address(session.publicKey).toScVal(),
    nativeToScVal(params.streamId, { type: "u64" }),
  ]);
}

export async function batchWithdrawFromStreams(
  session: WalletSession,
  params: BatchWithdrawParams,
): Promise<SorobanResult> {
  const { nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "batch_withdraw", [
    // A Vec needs its element type, not the bare "vec" tag: `nativeToScVal`
    // encodes each entry as the given type. Produces the same ScVal as
    // `xdr.ScVal.scvVec(ids.map(...))`.
    nativeToScVal(params.streamIds, { type: ["u64"] }),
  ]);
}

export async function pauseStream(
  session: WalletSession,
  params: PauseParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "pause_stream", [
    new Address(session.publicKey).toScVal(),
    nativeToScVal(params.streamId, { type: "u64" }),
  ]);
}

export async function resumeStream(
  session: WalletSession,
  params: ResumeParams,
): Promise<SorobanResult> {
  const { Address, nativeToScVal } = await loadStellarSdk();
  return freighterCall(session.publicKey, "resume_stream", [
    new Address(session.publicKey).toScVal(),
    nativeToScVal(params.streamId, { type: "u64" }),
  ]);
}
