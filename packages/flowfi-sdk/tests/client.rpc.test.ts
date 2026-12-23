/**
 * Live (non-shim) RPC paths of FlowFiClient: read simulation (#1976) and
 * submission / polling (#1977). `@stellar/stellar-sdk` is mocked so the
 * client's own wiring is what is under test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpcState = vi.hoisted(() => ({
  simulate: [] as unknown[],
  simulateResult: undefined as unknown,
  sendResult: undefined as unknown,
  txResults: [] as unknown[],
  getTxCalls: 0,
  serverUrls: [] as string[],
}));

vi.mock('@stellar/stellar-sdk', () => {
  class FakeAccount {
    constructor(
      public accountId: string,
      public seq: string,
    ) {}
  }
  class FakeContract {
    constructor(public contractId: string) {}
    call(method: string, ...args: unknown[]) {
      return { method, args };
    }
  }
  class FakeTx {
    constructor(
      public xdr: string,
      public source?: FakeAccount,
      public op?: { method: string; args: unknown[] },
    ) {}
    toXDR() {
      return this.xdr;
    }
  }
  class FakeBuilder {
    private op?: { method: string; args: unknown[] };
    constructor(
      public source: FakeAccount,
      public opts: unknown,
    ) {}
    addOperation(op: { method: string; args: unknown[] }) {
      this.op = op;
      return this;
    }
    setTimeout() {
      return this;
    }
    build() {
      return new FakeTx(`unsigned:${this.op?.method}`, this.source, this.op);
    }
    static fromXDR(xdr: string) {
      return new FakeTx(xdr);
    }
  }
  return {
    Account: FakeAccount,
    Contract: FakeContract,
    TransactionBuilder: FakeBuilder,
    Address: class {
      constructor(public address: string) {}
      toScVal() {
        return { scv: this.address, type: 'address' };
      }
    },
    xdr: {
      ScVal: class {
        static scvVec(values: unknown[]) {
          return { scv: values, type: 'vec' };
        }
      },
    },
    // Tag encoded args so tests can assert the ScVal type used.
    nativeToScVal: (v: unknown, opts?: { type?: string }) => ({ scv: v, type: opts?.type }),
    // "ScVals" in these tests are `{ native: x }` wrappers.
    scValToNative: (v: { native: unknown }) => v.native,
    rpc: {
      Server: class {
        constructor(url: string) {
          rpcState.serverUrls.push(url);
        }
        async simulateTransaction(tx: unknown) {
          rpcState.simulate.push(tx);
          return rpcState.simulateResult;
        }
        async sendTransaction() {
          return rpcState.sendResult;
        }
        async getTransaction() {
          rpcState.getTxCalls += 1;
          return rpcState.txResults.shift() ?? { status: 'NOT_FOUND' };
        }
      },
      Api: {
        isSimulationError: (sim: { error?: unknown }) => typeof sim?.error === 'string',
      },
      assembleTransaction: async (tx: unknown) => tx,
    },
  };
});

import { FlowFiClient } from '../src/client.js';
import { CustomSigner } from '../src/signers/index.js';

const CONFIG = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  contractId: 'CCONTRACT',
};

// Make the poll backoff instant.
vi.mock('../src/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/retry.js')>();
  return {
    ...actual,
    pollUntil: <T>(poll: () => Promise<T>, isDone: (r: T) => boolean, opts: object = {}) =>
      actual.pollUntil(poll, isDone, { ...opts, sleep: async () => {} }),
  };
});

const RAW_STREAM = {
  sender: 'GSENDER',
  recipient: 'GRECIP',
  token_address: 'CTOKEN',
  rate_per_second: 10n,
  deposited_amount: 1_000n,
  withdrawn_amount: 100n,
  start_time: 1_700_000_000n,
  last_update_time: 1_700_000_010n,
  cliff_time: undefined,
  is_active: true,
  paused: false,
  status: ['Active'],
  schedule: ['HybridCliffLinear', 1_700_000_050n, 300n],
};

beforeEach(() => {
  rpcState.simulate = [];
  rpcState.simulateResult = undefined;
  rpcState.sendResult = undefined;
  rpcState.txResults = [];
  rpcState.getTxCalls = 0;
  rpcState.serverUrls = [];
});

describe('FlowFiClient read simulation (#1976)', () => {
  it('getStream simulates get_stream with a u64 arg and decodes the record', async () => {
    rpcState.simulateResult = { result: { retval: { native: RAW_STREAM } } };
    const client = new FlowFiClient(CONFIG);

    const stream = await client.getStream(5n);

    expect(rpcState.serverUrls).toEqual([CONFIG.rpcUrl]);
    const tx = rpcState.simulate[0] as {
      source: { accountId: string; seq: string };
      op: { method: string; args: unknown[] };
    };
    expect(tx.op.method).toBe('get_stream');
    expect(tx.op.args).toEqual([{ scv: 5n, type: 'u64' }]);
    expect(tx.source.seq).toBe('0');
    expect(stream).toEqual({
      streamId: 5n,
      sender: 'GSENDER',
      recipient: 'GRECIP',
      tokenAddress: 'CTOKEN',
      ratePerSecond: 10n,
      depositedAmount: 1_000n,
      withdrawnAmount: 100n,
      startTime: 1_700_000_000n,
      lastUpdateTime: 1_700_000_010n,
      cliffTime: null,
      isActive: true,
      paused: false,
      status: 'Active',
      schedule: { kind: 'hybrid_cliff_linear', cliffTime: 1_700_000_050n, cliffUnlockAmount: 300n },
    });
  });

  it('getStream returns null for a missing stream (Option::None)', async () => {
    rpcState.simulateResult = { result: { retval: { native: null } } };
    expect(await new FlowFiClient(CONFIG).getStream(9n)).toBeNull();
  });

  it('decodes step-tranche schedules', async () => {
    rpcState.simulateResult = {
      result: {
        retval: {
          native: {
            ...RAW_STREAM,
            status: ['Completed'],
            schedule: ['StepTranches', [{ unlock_time: 10n, unlock_amount: 500n }]],
          },
        },
      },
    };
    const stream = await new FlowFiClient(CONFIG).getStream(1n);
    expect(stream?.status).toBe('Completed');
    expect(stream?.schedule).toEqual({ kind: 'step_tranches', steps: [{ unlockTime: 10n, unlockAmount: 500n }] });
  });

  it('getClaimableAmount and getStreamCount decode simulated values', async () => {
    const client = new FlowFiClient(CONFIG);

    rpcState.simulateResult = { result: { retval: { native: 250n } } };
    expect(await client.getClaimableAmount(3n)).toBe(250n);
    expect((rpcState.simulate[0] as { op: { method: string } }).op.method).toBe('get_claimable_amount');

    rpcState.simulateResult = { result: { retval: { native: null } } };
    expect(await client.getClaimableAmount(4n)).toBe(0n);

    rpcState.simulateResult = { result: { retval: { native: 12n } } };
    expect(await client.getStreamCount()).toBe(12n);
    expect((rpcState.simulate[2] as { op: { method: string; args: unknown[] } }).op).toEqual({
      method: 'stream_count',
      args: [],
    });
  });

  it('throws when simulation fails instead of returning null', async () => {
    rpcState.simulateResult = { error: 'HostError: contract trapped' };
    await expect(new FlowFiClient(CONFIG).getStreamCount()).rejects.toThrow(/stream_count simulation failed/);
  });
});

describe('FlowFiClient submission (#1977)', () => {
  // Only `simulateTransaction` is shimmed, so submission takes the live path.
  const shim = {
    async simulateTransaction() {
      return { minResourceFee: '100', assembledTx: { toXDR: () => 'assembled:tx' } };
    },
  };
  const signer = new CustomSigner('GSENDER', async (xdr) => `signed:${xdr}`);
  const params = { sender: 'GSENDER', recipient: 'GRECIP', tokenAddress: 'CTOKEN', amount: 1000n, duration: 100 };

  it('createStream polls getTransaction and returns the on-chain stream ID', async () => {
    rpcState.sendResult = { status: 'PENDING', hash: 'abc' };
    rpcState.txResults = [{ status: 'NOT_FOUND' }, { status: 'SUCCESS', returnValue: { native: 77n } }];

    const res = await new FlowFiClient(CONFIG, { rpcClient: shim }).createStream(params, signer);

    expect(res).toEqual({ streamId: 77n, transactionHash: 'abc' });
    expect(rpcState.getTxCalls).toBe(2);
  });

  it('throws on sendTransaction ERROR with the error result', async () => {
    rpcState.sendResult = { status: 'ERROR', hash: 'bad', errorResult: { toXDR: () => 'AAAA-err' } };
    await expect(new FlowFiClient(CONFIG, { rpcClient: shim }).createStream(params, signer)).rejects.toThrow(
      /bad rejected by RPC: AAAA-err/,
    );
    expect(rpcState.getTxCalls).toBe(0);
  });

  it('throws on TRY_AGAIN_LATER', async () => {
    rpcState.sendResult = { status: 'TRY_AGAIN_LATER', hash: 'later' };
    await expect(new FlowFiClient(CONFIG, { rpcClient: shim }).cancelStream(1n, signer)).rejects.toThrow(
      /TRY_AGAIN_LATER/,
    );
  });

  it('throws when the transaction FAILED on-chain', async () => {
    rpcState.sendResult = { status: 'PENDING', hash: 'f1' };
    rpcState.txResults = [{ status: 'FAILED', resultXdr: { toXDR: () => 'AAAA-failed' } }];
    await expect(new FlowFiClient(CONFIG, { rpcClient: shim }).topUpStream(1n, 5n, signer)).rejects.toThrow(
      /f1 failed on-chain: AAAA-failed/,
    );
  });

  it('polls a DUPLICATE submission to its outcome', async () => {
    rpcState.sendResult = { status: 'DUPLICATE', hash: 'dup' };
    rpcState.txResults = [{ status: 'SUCCESS' }];
    await expect(new FlowFiClient(CONFIG, { rpcClient: shim }).closeStream(1n, signer)).resolves.toEqual({
      transactionHash: 'dup',
    });
  });

  it('gives up when the transaction never lands', async () => {
    rpcState.sendResult = { status: 'PENDING', hash: 'lost' };
    await expect(new FlowFiClient(CONFIG, { rpcClient: shim }).cancelStream(1n, signer)).rejects.toThrow(
      /not done within maxRetries/,
    );
  });

  it('batchWithdraw reports the decoded withdrawn amount', async () => {
    rpcState.sendResult = { status: 'PENDING', hash: 'w1' };
    rpcState.txResults = [{ status: 'SUCCESS', returnValue: { native: 125n } }];
    const out = await new FlowFiClient(CONFIG, { rpcClient: shim }).batchWithdraw([2n], signer);
    expect(out).toEqual([{ streamId: 2n, amount: 125n, transactionHash: 'w1' }]);
  });
});
