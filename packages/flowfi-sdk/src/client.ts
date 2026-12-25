/**
 * High-level FlowFi client for direct Stellar ledger access.
 *
 * External dApps, payroll providers, and bots use this client to build,
 * simulate, sign, and submit FlowFi stream transactions WITHOUT routing
 * through the FlowFi backend API.
 *
 * ```ts
 * import { FlowFiClient, KeypairSigner } from '@flowfi/sdk';
 *
 * const client = new FlowFiClient({
 *   rpcUrl: 'https://soroban-testnet.stellar.org',
 *   networkPassphrase: 'Test SDF Network ; September 2015',
 *   contractId: 'C...',
 * });
 * const signer = new KeypairSigner(process.env.PAYROLL_SECRET!);
 * const { streamId } = await client.createStream(
 *   { sender, recipient, tokenAddress, amount: 1_000_000n, duration: 3600 },
 *   signer,
 * );
 * ```
 *
 * Works in browsers (pair with `FreighterSigner`) and Node.js (pair with
 * `KeypairSigner` or `CustomSigner`).
 */

import {
  buildCancelXdr,
  buildCloseXdr,
  buildCreateStreamXdr,
  buildTopUpXdr,
  buildBatchWithdrawXdr,
  MAX_BATCH_WITHDRAW,
  simulateAndAssemble,
  validateStreamParams,
  DEFAULT_FEE_BUFFER_MULTIPLIER,
} from './builder.js';
import { validateNetworkPassphrase } from './networks.js';
import { pollUntil, type PollRetryOptions } from './retry.js';
import type { Signer } from './signers/index.js';
import type {
  CreateStreamParams,
  FlowFiClientConfig,
  StreamDetails,
  StreamResult,
  StreamStatus,
  SubmitResult,
  VestingSchedule,
  WithdrawResult,
} from './types.js';

export type { FlowFiClientConfig };

/**
 * Source account for read-only simulations. Simulation never checks that the
 * source exists or signs, so the all-zero ed25519 key with sequence `0` lets
 * callers query without a funded account.
 */
const READ_ONLY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

/**
 * Backoff for `getTransaction` polling after submission: roughly 40 s in all,
 * which covers several ~5 s ledger closes.
 */
const TX_POLL_OPTIONS: PollRetryOptions = {
  initialDelayMs: 1_000,
  backoffFactor: 1.5,
  maxDelayMs: 5_000,
  maxRetries: 10,
};

/** Minimal view of the `rpc.Server` methods this client calls. */
interface RpcServer {
  simulateTransaction(tx: unknown): Promise<unknown>;
  sendTransaction(tx: unknown): Promise<unknown>;
  getTransaction(hash: string): Promise<unknown>;
}

export class FlowFiClient {
  private config: Required<Pick<FlowFiClientConfig, 'rpcUrl' | 'networkPassphrase' | 'contractId'>> &
    Pick<FlowFiClientConfig, 'feeBufferMultiplier'>;
  /** Injectable RPC shim used by unit tests to avoid network I/O. */
  private rpcClient?: unknown;

  constructor(config: FlowFiClientConfig, opts?: { rpcClient?: unknown }) {
    if (!config.rpcUrl || !config.networkPassphrase || !config.contractId) {
      throw new Error('FlowFiClient: rpcUrl, networkPassphrase and contractId are required');
    }
    // Fail fast on a mistyped passphrase: otherwise it only surfaces later as
    // an opaque signature/hash-mismatch error (see networks.ts).
    if (!config.allowCustomNetworkPassphrase) {
      const { valid, hint } = validateNetworkPassphrase(config.networkPassphrase);
      if (!valid) {
        throw new Error(`FlowFiClient: ${hint}`);
      }
    }
    this.config = {
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      contractId: config.contractId,
      feeBufferMultiplier: config.feeBufferMultiplier ?? DEFAULT_FEE_BUFFER_MULTIPLIER,
    };
    this.rpcClient = opts?.rpcClient;
  }

  /** Override the RPC client (tests / custom transports). */
  setRpcClient(client: unknown): void {
    this.rpcClient = client;
  }

  // ─── Write paths (build → simulate → sign → submit) ────────────────────────

  /** Create a stream and return its on-chain ID plus the submission hash. */
  async createStream(params: CreateStreamParams, signer: Signer): Promise<StreamResult> {
    validateCreateParams(params);
    const source = await signer.getPublicKey();
    const unsigned = await buildCreateStreamXdr(params, {
      sourceAccount: source,
      contractId: this.config.contractId,
      networkPassphrase: this.config.networkPassphrase,
    });
    const { transactionHash, returnValue } = await this.signAndSubmit(unsigned, signer);
    // `create_stream` returns the new u64 ID, decoded from the transaction
    // result by `submitSigned`; fall back to resolving it from the hash.
    const streamId = returnValue ?? (await this.pollStreamIdFromTx(transactionHash));
    return { streamId, transactionHash };
  }

  /** Withdraw all claimable funds for up to MAX_BATCH_WITHDRAW streams in a single atomic transaction. */
  async batchWithdraw(streamIds: bigint[], signer: Signer): Promise<WithdrawResult[]> {
    if (streamIds.length === 0) throw new Error('batchWithdraw: streamIds must not be empty');
    if (streamIds.length > MAX_BATCH_WITHDRAW) {
      throw new Error(`batchWithdraw: cannot withdraw more than ${MAX_BATCH_WITHDRAW} streams per transaction (got ${streamIds.length})`);
    }
    const recipient = await signer.getPublicKey();
    const unsigned = await buildBatchWithdrawXdr(streamIds, recipient, this.baseBuildArgs(recipient));
    const { transactionHash, returnValue, decodedReturnValue } = await this.signAndSubmit(unsigned, signer);
    if (Array.isArray(decodedReturnValue)) {
      return decodedReturnValue.map((entry) => {
        const [id, amount] = entry as [bigint | number, bigint | number];
        return { streamId: BigInt(id), amount: BigInt(amount), transactionHash };
      });
    }
    return streamIds.map((streamId) => ({ streamId, amount: returnValue ?? 0n, transactionHash }));
  }

  /** Top up an active stream with additional tokens (sender-signed). */
  async topUpStream(streamId: bigint, amount: bigint, signer: Signer): Promise<SubmitResult> {
    if (amount <= 0n) throw new Error('topUpStream: amount must be > 0');
    const sender = await signer.getPublicKey();
    const unsigned = await buildTopUpXdr(streamId, sender, amount, this.baseBuildArgs(sender));
    const { transactionHash } = await this.signAndSubmit(unsigned, signer);
    return { transactionHash };
  }

  /** Cancel an active stream (sender-signed; settles + refunds). */
  async cancelStream(streamId: bigint, signer: Signer): Promise<SubmitResult> {
    const sender = await signer.getPublicKey();
    const unsigned = await buildCancelXdr(streamId, sender, this.baseBuildArgs(sender));
    const { transactionHash } = await this.signAndSubmit(unsigned, signer);
    return { transactionHash };
  }

  /** Prune a fully settled stream's storage entry (sender/recipient/admin). */
  async closeStream(streamId: bigint, signer: Signer): Promise<SubmitResult> {
    const caller = await signer.getPublicKey();
    const unsigned = await buildCloseXdr(streamId, caller, this.baseBuildArgs(caller));
    const { transactionHash } = await this.signAndSubmit(unsigned, signer);
    return { transactionHash };
  }

  // ─── Read paths (no signing required) ──────────────────────────────────────

  /** Fetch a stream record. Returns `null` when pruned / non-existent. */
  async getStream(streamId: bigint): Promise<StreamDetails | null> {
    // The injected test shim returns canned ledger entries (see tests/client.test.ts).
    if (this.rpcClient && typeof (this.rpcClient as { getStream?: unknown }).getStream === 'function') {
      return (this.rpcClient as { getStream: (id: bigint) => Promise<StreamDetails | null> }).getStream(streamId);
    }
    // Production path: simulate `get_stream` and decode the ScVal result.
    // Kept side-effect free; submission never happens for reads.
    const { nativeToScVal } = await import('@stellar/stellar-sdk');
    const raw = await this.simulateRead<RawStream | null | undefined>('get_stream', [
      nativeToScVal(streamId, { type: 'u64' }),
    ]);
    return raw == null ? null : decodeStream(streamId, raw);
  }

  /** Current claimable amount without mutating state. */
  async getClaimableAmount(streamId: bigint): Promise<bigint> {
    if (this.rpcClient && typeof (this.rpcClient as { getClaimableAmount?: unknown }).getClaimableAmount === 'function') {
      return (this.rpcClient as { getClaimableAmount: (id: bigint) => Promise<bigint> }).getClaimableAmount(streamId);
    }
    const { nativeToScVal } = await import('@stellar/stellar-sdk');
    // `Option<i128>`: `None` (missing stream) reads as zero claimable.
    const value = await this.simulateRead<bigint | number | null | undefined>('get_claimable_amount', [
      nativeToScVal(streamId, { type: 'u64' }),
    ]);
    return BigInt(value ?? 0);
  }

  /**
   * Number of streams ever created, i.e. the highest stream ID issued.
   *
   * This is the contract's monotonic ID counter, not a count of active
   * streams, so it is stable as a pagination cursor width and `0n` on a fresh
   * deployment.
   */
  async getStreamCount(): Promise<bigint> {
    if (this.rpcClient && typeof (this.rpcClient as { getStreamCount?: unknown }).getStreamCount === 'function') {
      return (this.rpcClient as { getStreamCount: () => Promise<bigint> }).getStreamCount();
    }
    const value = await this.simulateRead<bigint | number | null | undefined>('stream_count', []);
    return BigInt(value ?? 0);
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private baseBuildArgs(sourceAccount: string): {
    sourceAccount: string;
    contractId: string;
    networkPassphrase: string;
  } {
    return {
      sourceAccount,
      contractId: this.config.contractId,
      networkPassphrase: this.config.networkPassphrase,
    };
  }

  /**
   * The RPC transport: the injected client when it implements `method`,
   * otherwise a live `rpc.Server` for the configured URL. Imported lazily so
   * unit tests with an injected shim never touch the network.
   */
  private async server(method: keyof RpcServer): Promise<RpcServer> {
    if (this.rpcClient && typeof (this.rpcClient as Record<string, unknown>)[method] === 'function') {
      return this.rpcClient as RpcServer;
    }
    const { rpc } = await import('@stellar/stellar-sdk');
    return new rpc.Server(this.config.rpcUrl, {
      allowHttp: this.config.rpcUrl.startsWith('http://'),
    }) as unknown as RpcServer;
  }

  private async signAndSubmit(
    unsignedXdr: string,
    signer: Signer,
  ): Promise<{ transactionHash: string; returnValue?: bigint; decodedReturnValue?: unknown }> {
    const { assembledXdr } = await simulateAndAssemble({
      unsignedXdr,
      networkPassphrase: this.config.networkPassphrase,
      rpcUrl: this.config.rpcUrl,
      feeBufferMultiplier: this.config.feeBufferMultiplier,
      rpcClient: this.rpcClient as { simulateTransaction(tx: unknown): Promise<unknown> } | undefined,
    });

    const signedXdr = await signer.signTransaction(assembledXdr, {
      networkPassphrase: this.config.networkPassphrase,
    });

    return this.submitSigned(signedXdr);
  }

  private async submitSigned(
    signedXdr: string,
  ): Promise<{ transactionHash: string; returnValue?: bigint; decodedReturnValue?: unknown }> {
    if (this.rpcClient && typeof (this.rpcClient as { sendTransaction?: unknown }).sendTransaction === 'function') {
      return (this.rpcClient as { sendTransaction: (xdr: string) => Promise<{ transactionHash: string; returnValue?: bigint; decodedReturnValue?: unknown }> }).sendTransaction(signedXdr);
    }
    const { TransactionBuilder, scValToNative } = await import('@stellar/stellar-sdk');
    const server = await this.server('sendTransaction');
    const tx = TransactionBuilder.fromXDR(signedXdr, this.config.networkPassphrase);
    const sent = (await server.sendTransaction(tx)) as {
      status?: string;
      hash?: string;
      errorResult?: unknown;
    };

    switch (sent.status) {
      case 'ERROR':
        throw new Error(
          `FlowFiClient: transaction ${sent.hash ?? ''} rejected by RPC: ${describeXdr(sent.errorResult)}`,
        );
      case 'TRY_AGAIN_LATER':
        throw new Error(
          `FlowFiClient: RPC asked to retry transaction ${sent.hash ?? ''} later (TRY_AGAIN_LATER); it was not submitted`,
        );
      case 'PENDING':
      case 'DUPLICATE':
        // DUPLICATE: the same envelope is already in flight; its outcome is
        // the one to report, so poll it like a fresh submission.
        break;
      default:
        throw new Error(`FlowFiClient: unexpected sendTransaction status ${String(sent.status)}`);
    }
    if (!sent.hash) throw new Error('FlowFiClient: sendTransaction returned no transaction hash');

    const result = await this.awaitTransaction(sent.hash);
    const decoded = result.returnValue === undefined ? undefined : scValToNative(result.returnValue as never);
    return {
      transactionHash: sent.hash,
      returnValue: typeof decoded === 'bigint' || typeof decoded === 'number' ? BigInt(decoded) : undefined,
      decodedReturnValue: decoded,
    };
  }

  /**
   * Poll `getTransaction(hash)` until the ledger has a verdict. Resolves with
   * the successful response, throws if the transaction `FAILED` on-chain or
   * never landed within {@link TX_POLL_OPTIONS}.
   */
  private async awaitTransaction(hash: string): Promise<{ status: string; returnValue?: unknown }> {
    const server = await this.server('getTransaction');
    const result = (await pollUntil(
      () => server.getTransaction(hash) as Promise<{ status: string; returnValue?: unknown; resultXdr?: unknown }>,
      (r) => r.status === 'SUCCESS' || r.status === 'FAILED',
      TX_POLL_OPTIONS,
    )) as { status: string; returnValue?: unknown; resultXdr?: unknown };

    if (result.status === 'FAILED') {
      throw new Error(`FlowFiClient: transaction ${hash} failed on-chain: ${describeXdr(result.resultXdr)}`);
    }
    return result;
  }

  /**
   * Resolve the stream ID created by `transactionHash` when the submission
   * did not already carry it: from the injected indexer shim, or by reading
   * the `create_stream` return value from the transaction result.
   */
  private async pollStreamIdFromTx(transactionHash: string): Promise<bigint> {
    if (this.rpcClient && typeof (this.rpcClient as { getStreamIdForTx?: unknown }).getStreamIdForTx === 'function') {
      return (this.rpcClient as { getStreamIdForTx: (h: string) => Promise<bigint> }).getStreamIdForTx(transactionHash);
    }
    const { scValToNative } = await import('@stellar/stellar-sdk');
    const result = await this.awaitTransaction(transactionHash);
    const decoded = result.returnValue === undefined ? undefined : scValToNative(result.returnValue as never);
    if (typeof decoded !== 'bigint' && typeof decoded !== 'number') {
      throw new Error(`FlowFiClient: transaction ${transactionHash} returned no stream ID`);
    }
    return BigInt(decoded);
  }

  /**
   * Simulate a read-only contract call and decode its return value.
   *
   * `args` must already be ScVals (`nativeToScVal(..)` / `Address.toScVal()`).
   * Nothing is signed or submitted.
   */
  private async simulateRead<T>(method: string, args: unknown[]): Promise<T> {
    const { Account, Contract, TransactionBuilder, rpc, scValToNative } = await import('@stellar/stellar-sdk');
    const server = await this.server('simulateTransaction');

    const contract = new Contract(this.config.contractId);
    const tx = new TransactionBuilder(new Account(READ_ONLY_SOURCE, '0'), {
      fee: '100',
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(contract.call(method, ...(args as never[])))
      .setTimeout(30)
      .build();

    const simulation = (await server.simulateTransaction(tx)) as {
      error?: unknown;
      result?: { retval?: unknown };
    };
    if (rpc.Api.isSimulationError(simulation as never) || simulation.error) {
      throw new Error(`FlowFiClient: ${method} simulation failed: ${String(simulation.error)}`);
    }
    const retval = simulation.result?.retval;
    if (retval === undefined) {
      throw new Error(`FlowFiClient: ${method} simulation returned no result`);
    }
    return scValToNative(retval as never) as T;
  }
}

/** `Stream` as `scValToNative` decodes it: snake_case keys, enums as tuples. */
interface RawStream {
  sender: string;
  recipient: string;
  token_address: string;
  rate_per_second: bigint;
  deposited_amount: bigint;
  withdrawn_amount: bigint;
  start_time: bigint;
  last_update_time: bigint;
  cliff_time?: bigint | null;
  is_active: boolean;
  paused: boolean;
  status: unknown;
  schedule?: unknown;
}

/**
 * A `#[contracttype]` enum decodes to `[variantName, ...fields]`; accept a bare
 * string too so hand-built fixtures stay valid.
 */
function enumVariant(value: unknown): { name: string; fields: unknown[] } {
  if (Array.isArray(value)) return { name: String(value[0]), fields: value.slice(1) };
  return { name: String(value), fields: [] };
}

function decodeSchedule(value: unknown): VestingSchedule | undefined {
  if (value === undefined || value === null) return undefined;
  const { name, fields } = enumVariant(value);
  switch (name) {
    case 'Linear':
      return { kind: 'linear' };
    case 'StepTranches': {
      const steps = (fields[0] as { unlock_time: bigint; unlock_amount: bigint }[] | undefined) ?? [];
      return {
        kind: 'step_tranches',
        steps: steps.map((step) => ({ unlockTime: step.unlock_time, unlockAmount: step.unlock_amount })),
      };
    }
    case 'HybridCliffLinear':
      return {
        kind: 'hybrid_cliff_linear',
        cliffTime: BigInt(fields[0] as bigint),
        cliffUnlockAmount: BigInt(fields[1] as bigint),
      };
    default:
      return undefined;
  }
}

function decodeStream(streamId: bigint, raw: RawStream): StreamDetails {
  return {
    streamId,
    sender: raw.sender,
    recipient: raw.recipient,
    tokenAddress: raw.token_address,
    ratePerSecond: BigInt(raw.rate_per_second),
    depositedAmount: BigInt(raw.deposited_amount),
    withdrawnAmount: BigInt(raw.withdrawn_amount),
    startTime: BigInt(raw.start_time),
    lastUpdateTime: BigInt(raw.last_update_time),
    cliffTime: raw.cliff_time == null ? null : BigInt(raw.cliff_time),
    isActive: raw.is_active,
    paused: raw.paused,
    status: enumVariant(raw.status).name as StreamStatus,
    schedule: decodeSchedule(raw.schedule),
  };
}

/** Render an XDR result object (or raw value) for an error message. */
function describeXdr(value: unknown): string {
  if (value === undefined || value === null) return 'no result details';
  const toXdr = (value as { toXDR?: (format: string) => string }).toXDR;
  if (typeof toXdr === 'function') {
    try {
      return toXdr.call(value, 'base64');
    } catch {
      // Fall through to String() below.
    }
  }
  return String(value);
}

function validateCreateParams(params: CreateStreamParams): void {
  validateStreamParams(params);
}
