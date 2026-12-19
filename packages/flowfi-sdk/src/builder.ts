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
  const { Account, Contract, TransactionBuilder, nativeToScVal } = await import(
    '@stellar/stellar-sdk'
  );

  const { sourceAccount, contractId, networkPassphrase, method, methodArgs, baseFeeStroops } = args;

  // The sequence number is a placeholder for offline building; `simulateTransaction`
  // + `assembleTransaction` (or the RPC `prepareTransaction` flow) refreshes it
  // against the live account entry before submission. Callers that need an exact
  // sequence should fetch it via `server.getAccount(source)` first.
  const source = new Account(sourceAccount, '0');
  const contract = new Contract(contractId);

  const encodedArgs = encodeMethodArgs(method, methodArgs, { nativeToScVal });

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

/** Encode high-level JS args into ScVals per contract method. */
function encodeMethodArgs(
  method: string,
  methodArgs: unknown[],
  codecs: { nativeToScVal: (v: unknown, opts?: any) => any },
): any[] {
  const { nativeToScVal } = codecs;
  switch (method) {
    case 'create_stream':
    case 'create_stream_with_cliff': {
      const [sender, recipient, token, amount, duration, cliff] = methodArgs as [
        string,
        string,
        string,
        bigint,
        number,
        number?,
      ];
      const out: unknown[] = [sender, recipient, token, nativeToScVal(amount, { type: 'i128' }), nativeToScVal(duration, { type: 'u64' })];
      if (cliff !== undefined) out.push(nativeToScVal(cliff, { type: 'u64' }));
      return out;
    }
    case 'withdraw':
    case 'cancel_stream':
    case 'close_stream':
    case 'top_up_stream':
    case 'get_stream':
    case 'get_claimable_amount':
    case 'batch_withdraw':
      // Mixed address/u64/i128 args — pass through addresses as-is and let the
      // caller pre-encode numeric ScVals where needed. Most flows below already
      // pass ScVals, so this stays forward-compatible.
      return methodArgs;
    default:
      return methodArgs;
  }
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

  const { nativeToScVal, Address } = await import('@stellar/stellar-sdk');
  void Address;
  const method = cliffDuration !== undefined ? 'create_stream_with_cliff' : 'create_stream';
  const methodArgs: unknown[] = [
    params.sender,
    params.recipient,
    params.tokenAddress,
    amount,
    duration,
    ...(cliffDuration !== undefined ? [cliffDuration] : []),
  ];
  void nativeToScVal;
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


/** Build a `withdraw` envelope for a single stream. */
export async function buildWithdrawXdr(
  streamId: bigint,
  recipient: string,
  build: BuildCallArgs,
): Promise<string> {
  const { nativeToScVal } = await import('@stellar/stellar-sdk');
  return buildContractCallXdr({
    ...build,
    method: 'withdraw',
    methodArgs: [recipient, nativeToScVal(streamId, { type: 'u64' })],
  });
}

/** Build a `top_up_stream` envelope. */
export async function buildTopUpXdr(
  streamId: bigint,
  sender: string,
  amount: bigint,
  build: BuildCallArgs,
): Promise<string> {
  const { nativeToScVal } = await import('@stellar/stellar-sdk');
  return buildContractCallXdr({
    ...build,
    method: 'top_up_stream',
    methodArgs: [
      sender,
      nativeToScVal(streamId, { type: 'u64' }),
      nativeToScVal(amount, { type: 'i128' }),
    ],
  });
}

/** Build a `cancel_stream` envelope. */
export async function buildCancelXdr(
  streamId: bigint,
  sender: string,
  build: BuildCallArgs,
): Promise<string> {
  const { nativeToScVal } = await import('@stellar/stellar-sdk');
  return buildContractCallXdr({
    ...build,
    method: 'cancel_stream',
    methodArgs: [sender, nativeToScVal(streamId, { type: 'u64' })],
  });
}

/** Build a `close_stream` envelope (storage reclamation, issue #1441). */
export async function buildCloseXdr(
  streamId: bigint,
  caller: string,
  build: BuildCallArgs,
): Promise<string> {
  const { nativeToScVal } = await import('@stellar/stellar-sdk');
  return buildContractCallXdr({
    ...build,
    method: 'close_stream',
    methodArgs: [caller, nativeToScVal(streamId, { type: 'u64' })],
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
