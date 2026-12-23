/**
 * Soroban transaction construction + simulation pipeline.
 *
 * Responsibilities:
 * - Build unsigned contract-invocation transactions for each FlowFi entrypoint.
 * - Run `simulateTransaction` against the Soroban RPC so footprint keys and
 *   authorization entries are attached automatically.
 * - Apply a configurable resource-fee safety buffer before signing.
 */

import type { CreateStreamParams } from './types.js';
export {
  calculateRatePerSecond,
  calculateAlignedDeposit,
  calculateRequiredDeposit,
} from './math.js';


export interface BuildCallArgs {
  /** Source account (G...) paying the fee and authorizing the call. */
  sourceAccount: string;
  contractId: string;
  networkPassphrase: string;
}

export interface SimulationAdapter {
  simulateTransaction(tx: unknown): Promise<{
    assembledTx?: unknown;
    minResourceFee?: string | number | bigint;
    error?: unknown;
  }>;
  getAccount?(address: string): Promise<unknown>;
}

/** Default fee buffer: 25% on top of the simulated minimum resource fee. */
export const DEFAULT_FEE_BUFFER_MULTIPLIER = 1.25;

/** Minimum base fee in stroops used when simulation gives no fee hint. */
export const FALLBACK_BASE_FEE_STROOPS = 100;

const BPS_DENOMINATOR = 10_000n;

/**
 * Apply a multiplicative safety buffer to a simulated resource fee.
 *
 * The multiplier is taken to basis points (1.25 → 12_500 bps, to the nearest
 * 0.0001) and the fee is scaled with exact `bigint` arithmetic, so a fee above
 * `Number.MAX_SAFE_INTEGER` keeps every digit. Always rounds up so the padded
 * fee is never below the simulation minimum.
 *
 * @throws if `multiplier` is not a finite number >= 1 (`NaN` and `Infinity`
 * included), or if `minResourceFee` is negative.
 */
export function applyFeeBuffer(minResourceFee: bigint, multiplier = DEFAULT_FEE_BUFFER_MULTIPLIER): string {
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier < 1) {
    throw new Error(`applyFeeBuffer: multiplier must be a finite number >= 1, got ${String(multiplier)}`);
  }
  if (minResourceFee < 0n) {
    throw new Error(`applyFeeBuffer: minResourceFee must not be negative, got ${minResourceFee}`);
  }
  const bps = BigInt(Math.round(multiplier * Number(BPS_DENOMINATOR)));
  const scaled = minResourceFee * bps;
  // Ceiling division: round any remainder up.
  return ((scaled + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR).toString();
}

/**
 * Build an unsigned Soroban contract-invocation transaction envelope (base64 XDR).
 *
 * This is intentionally thin: argument encoding follows the `stream_contract`
 * interface (`create_stream`, `withdraw`, `top_up_stream`, `cancel_stream`,
 * `close_stream`, `get_stream`, `get_claimable_amount`).
 */
export async function buildContractCallXdr(args: {
  sourceAccount: string;
  contractId: string;
  networkPassphrase: string;
  method: string;
  methodArgs: unknown[];
  baseFeeStroops?: number;
}): Promise<string> {
  const sdk = await import('@stellar/stellar-sdk');
  const { Account, Contract, TransactionBuilder } = sdk;

  const { sourceAccount, contractId, networkPassphrase, method, methodArgs, baseFeeStroops } = args;

  // The sequence number is a placeholder for offline building; `simulateTransaction`
  // + `assembleTransaction` (or the RPC `prepareTransaction` flow) refreshes it
  // against the live account entry before submission. Callers that need an exact
  // sequence should fetch it via `server.getAccount(source)` first.
  const source = new Account(sourceAccount, '0');
  const contract = new Contract(contractId);

  const encodedArgs = encodeMethodArgs(method, methodArgs, sdk as unknown as ScValCodecs);

  const op = (contract as any).call(method, ...(encodedArgs as any[]));
  const tx = new TransactionBuilder(source, {
    fee: String(baseFeeStroops ?? FALLBACK_BASE_FEE_STROOPS),
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(300)
    .build();

  return tx.toXDR();
}

/** The subset of `@stellar/stellar-sdk` used to encode contract arguments. */
export interface ScValCodecs {
  nativeToScVal: (value: unknown, opts?: { type?: unknown }) => unknown;
  Address: new (address: string) => { toScVal(): unknown };
  xdr: { ScVal: { scvVec(values: unknown[]): unknown } & (abstract new (...args: never[]) => unknown) };
}

type ArgKind = 'address' | 'i128' | 'u64' | 'vec<u64>';

/**
 * Argument kinds for every `stream_contract` entrypoint, in call order.
 * Mirrors the Rust signatures in `contracts/stream_contract/src/lib.rs`.
 */
const METHOD_ARG_KINDS: Record<string, ArgKind[]> = {
  create_stream: ['address', 'address', 'address', 'i128', 'u64'],
  create_stream_with_cliff: ['address', 'address', 'address', 'i128', 'u64', 'u64'],
  withdraw: ['address', 'u64'],
  batch_withdraw: ['address', 'vec<u64>'],
  top_up_stream: ['address', 'u64', 'i128'],
  cancel_stream: ['address', 'u64'],
  close_stream: ['address', 'u64'],
  get_stream: ['u64'],
  get_claimable_amount: ['u64'],
};

function isScVal(value: unknown, codecs: ScValCodecs): boolean {
  const ScVal = codecs.xdr?.ScVal as unknown;
  return typeof ScVal === 'function' && value instanceof (ScVal as new () => unknown);
}

function encodeArg(value: unknown, kind: ArgKind, codecs: ScValCodecs): unknown {
  // Already-encoded values pass through, so callers that pre-encode keep working.
  if (isScVal(value, codecs)) return value;

  switch (kind) {
    case 'address':
      if (typeof value === 'string') return new codecs.Address(value).toScVal();
      if (value && typeof (value as { toScVal?: unknown }).toScVal === 'function') {
        return (value as { toScVal(): unknown }).toScVal();
      }
      throw new TypeError(`expected a Stellar address string, got ${typeof value}`);
    case 'vec<u64>':
      if (!Array.isArray(value)) {
        throw new TypeError('expected an array of stream ids');
      }
      return codecs.xdr.ScVal.scvVec(value.map((id) => encodeArg(id, 'u64', codecs)));
    default:
      return codecs.nativeToScVal(value, { type: kind });
  }
}

/**
 * Encode high-level JS args into `xdr.ScVal`s for a `stream_contract` method.
 *
 * Addresses (`G...` accounts or `C...` contracts) become `Address` ScVals,
 * stream ids `u64`, amounts `i128`, and `batch_withdraw` ids a `Vec<u64>`.
 * Arguments that are already `xdr.ScVal`s are passed through unchanged.
 * Unknown methods are passed through as-is.
 */
export function encodeMethodArgs(
  method: string,
  methodArgs: unknown[],
  codecs: ScValCodecs,
): unknown[] {
  const kinds = METHOD_ARG_KINDS[method];
  if (!kinds) return methodArgs;

  if (methodArgs.length !== kinds.length) {
    throw new Error(
      `${method}: expected ${kinds.length} arguments, got ${methodArgs.length}`,
    );
  }

  return methodArgs.map((value, i) => {
    try {
      return encodeArg(value, kinds[i]!, codecs);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${method}: invalid argument ${i} (${kinds[i]}): ${reason}`);
    }
  });
}

/**
 * Validates stream timestamps and positive amounts before building contract invocation XDR (#1659).
 */
export function validateStreamParams(params: CreateStreamParams): void {
  const amount = params.amount ?? params.depositAmount;
  if (amount === undefined || amount <= 0n) {
    throw new Error('createStream: depositAmount must be greater than 0');
  }

  if (params.startTime !== undefined && params.stopTime !== undefined) {
    const start = BigInt(params.startTime);
    const stop = BigInt(params.stopTime);
    if (stop <= start) {
      throw new Error('createStream: stopTime must be greater than startTime');
    }
    if (params.cliffTime !== undefined) {
      const cliff = BigInt(params.cliffTime);
      if (cliff < start) {
        throw new Error('createStream: cliffTime cannot be before startTime');
      }
      if (cliff > stop) {
        throw new Error('createStream: cliffTime cannot be after stopTime');
      }
    }
  }

  if (params.duration !== undefined) {
    if (params.duration <= 0) {
      throw new Error('createStream: duration must be > 0');
    }
    if (params.cliffDuration !== undefined) {
      if (params.cliffDuration <= 0 || params.cliffDuration > params.duration) {
        throw new Error('createStream: cliffDuration must satisfy 0 < cliff <= duration');
      }
    }
  }
}

/** Build a `create_stream` (or cliff variant) unsigned envelope. */
export async function buildCreateStreamXdr(
  params: CreateStreamParams,
  build: BuildCallArgs,
): Promise<string> {
  validateStreamParams(params);

  const amount = (params.amount ?? params.depositAmount)!;
  let duration = params.duration;
  let cliffDuration = params.cliffDuration;

  if (duration === undefined && params.startTime !== undefined && params.stopTime !== undefined) {
    duration = Number(BigInt(params.stopTime) - BigInt(params.startTime));
    if (params.cliffTime !== undefined) {
      cliffDuration = Number(BigInt(params.cliffTime) - BigInt(params.startTime));
    }
  }

  if (duration === undefined) {
    throw new Error('createStream: duration or (startTime and stopTime) must be provided');
  }

  const method = cliffDuration !== undefined ? 'create_stream_with_cliff' : 'create_stream';
  const methodArgs: unknown[] = [
    params.sender,
    params.recipient,
    params.tokenAddress,
    amount,
    duration,
    ...(cliffDuration !== undefined ? [cliffDuration] : []),
  ];
  return buildContractCallXdr({
    sourceAccount: build.sourceAccount,
    contractId: build.contractId,
    networkPassphrase: build.networkPassphrase,
    method,
    methodArgs,
  });
}

/**
 * Standalone Soroban transaction builder for FlowFi streams (#1659).
 */
export class StreamTransactionBuilder {
  constructor(private buildArgs?: BuildCallArgs) {}

  static async createStream(params: CreateStreamParams, build: BuildCallArgs): Promise<string> {
    return buildCreateStreamXdr(params, build);
  }

  async createStream(params: CreateStreamParams, build?: BuildCallArgs): Promise<string> {
    const args = build ?? this.buildArgs;
    if (!args) {
      throw new Error('StreamTransactionBuilder: build args (sourceAccount, contractId, networkPassphrase) are required');
    }
    return buildCreateStreamXdr(params, args);
  }
}


export const MAX_BATCH_WITHDRAW = 30;

/** Build a `withdraw` envelope for a single stream. */
export async function buildWithdrawXdr(
  streamId: bigint,
  recipient: string,
  build: BuildCallArgs,
): Promise<string> {
  return buildContractCallXdr({
    ...build,
    method: 'withdraw',
    methodArgs: [recipient, streamId],
  });
}

/** Build a `batch_withdraw` envelope for up to MAX_BATCH_WITHDRAW (30) streams. */
export async function buildBatchWithdrawXdr(
  streamIds: bigint[],
  recipient: string,
  build: BuildCallArgs,
): Promise<string> {
  if (streamIds.length === 0) {
    throw new Error('batchWithdraw: streamIds must not be empty');
  }
  if (streamIds.length > MAX_BATCH_WITHDRAW) {
    throw new Error(`batchWithdraw: cannot withdraw more than ${MAX_BATCH_WITHDRAW} streams per transaction (got ${streamIds.length})`);
  }
  return buildContractCallXdr({
    ...build,
    method: 'batch_withdraw',
    methodArgs: [recipient, streamIds],
  });
}

/** Build a `top_up_stream` envelope. */
export async function buildTopUpXdr(
  streamId: bigint,
  sender: string,
  amount: bigint,
  build: BuildCallArgs,
): Promise<string> {
  return buildContractCallXdr({
    ...build,
    method: 'top_up_stream',
    methodArgs: [sender, streamId, amount],
  });
}

/** Build a `cancel_stream` envelope. */
export async function buildCancelXdr(
  streamId: bigint,
  sender: string,
  build: BuildCallArgs,
): Promise<string> {
  return buildContractCallXdr({
    ...build,
    method: 'cancel_stream',
    methodArgs: [sender, streamId],
  });
}

/** Build a `close_stream` envelope (storage reclamation, issue #1441). */
export async function buildCloseXdr(
  streamId: bigint,
  caller: string,
  build: BuildCallArgs,
): Promise<string> {
  return buildContractCallXdr({
    ...build,
    method: 'close_stream',
    methodArgs: [caller, streamId],
  });
}

/**
 * Simulate an unsigned envelope and return the assembled (ready-to-sign) XDR
 * plus the buffered resource fee.
 *
 * The RPC simulation attaches footprint keys + auth entries; callers sign the
 * returned `assembledXdr`, never the input.
 */
export async function simulateAndAssemble(args: {
  unsignedXdr: string;
  networkPassphrase: string;
  rpcUrl: string;
  feeBufferMultiplier?: number;
  rpcClient?: {
    simulateTransaction(tx: unknown): Promise<unknown>;
  };
}): Promise<{ assembledXdr: string; resourceFee: string }> {
  const stellar = await import('@stellar/stellar-sdk');
  const { TransactionBuilder, rpc } = stellar;
  const multiplier = args.feeBufferMultiplier ?? DEFAULT_FEE_BUFFER_MULTIPLIER;

  const tx = TransactionBuilder.fromXDR(args.unsignedXdr, args.networkPassphrase);

  const server = args.rpcClient ?? new rpc.Server(args.rpcUrl, { allowHttp: args.rpcUrl.startsWith('http://') });
  const simulation = (await (server as unknown as SimulationAdapter).simulateTransaction(tx)) as {
    error?: unknown;
    minResourceFee?: string;
    assembledTx?: unknown;
  };

  if (simulation.error) {
    throw new Error(`simulateAndAssemble: simulation failed: ${JSON.stringify(simulation.error)}`);
  }

  const minFee = BigInt(simulation.minResourceFee ?? FALLBACK_BASE_FEE_STROOPS);
  const resourceFee = applyFeeBuffer(minFee, multiplier);

  // A pre-assembled transaction supplied by the RPC client (test doubles) is
  // used as given.
  if (simulation.assembledTx) {
    const assembledXdr = (simulation.assembledTx as { toXDR?: () => string }).toXDR?.() ?? args.unsignedXdr;
    return { assembledXdr, resourceFee };
  }

  // `assembleTransaction` merges the simulation's footprint and auth into a
  // TransactionBuilder whose Soroban data carries the simulated resource fee.
  // Swap in the buffered fee before building: `build()` then charges the
  // classic fee plus the buffered resource fee, so the envelope the caller
  // signs carries the same `resourceFee` this function returns.
  const builder = rpc.assembleTransaction(
    tx as Parameters<typeof rpc.assembleTransaction>[0],
    simulation as Parameters<typeof rpc.assembleTransaction>[1],
  );
  const parsed = rpc.parseRawSimulation(simulation as Parameters<typeof rpc.parseRawSimulation>[0]);
  if (rpc.Api.isSimulationSuccess(parsed)) {
    builder.setSorobanData(
      new stellar.SorobanDataBuilder(parsed.transactionData.build()).setResourceFee(BigInt(resourceFee)).build(),
    );
  }
  const assembledXdr = builder.build().toXDR();

  return { assembledXdr, resourceFee };
}
