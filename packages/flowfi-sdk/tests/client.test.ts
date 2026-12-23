import { describe, it, expect, vi, beforeEach } from 'vitest';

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
      return { method, args, contractId: this.contractId };
    }
  }
  class FakeTx {
    constructor(public xdr: string) {}
    toXDR() {
      return this.xdr;
    }
    sign() {}
  }
  class FakeBuilder {
    private ops: unknown[] = [];
    constructor(
      public source: FakeAccount,
      public opts: unknown,
    ) {}
    addOperation(op: unknown) {
      this.ops.push(op);
      return this;
    }
    setTimeout(_t: number) {
      return this;
    }
    build() {
      const op = this.ops[0] as { method?: string };
      return new FakeTx(`unsigned:${op?.method ?? 'unknown'}`);
    }
    static fromXDR(xdr: string) {
      return new FakeTx(xdr);
    }
  }
  return {
    Account: FakeAccount,
    Contract: FakeContract,
    TransactionBuilder: FakeBuilder,
    Keypair: {
      fromSecret: (secret: string) => ({
        publicKey: () => `G${secret.slice(1, 8)}`,
        sign: () => {},
      }),
    },
    Address: class {
      constructor(public address: string) {}
      toScVal() {
        return { scv: `address:${this.address}` };
      }
    },
    xdr: {
      ScVal: class {
        static scvVec(values: unknown[]) {
          return { scv: 'vec', values };
        }
      },
    },
    nativeToScVal: (v: unknown) => ({ scv: String(v) }),
    scValToNative: (v: unknown) => v,
    rpc: {
      Server: class {
        async simulateTransaction() {
          return { minResourceFee: '100', assembledTx: new FakeTx('assembled:tx') };
        }
        async sendTransaction() {
          return { hash: 'txhash123' };
        }
      },
      assembleTransaction: async (tx: FakeTx) => tx,
    },
  };
});

vi.mock('@stellar/freighter-api', () => ({
  requestAccess: async () => ({ address: 'GFREIGHTER' }),
  signTransaction: async (xdr: string) => `signed:${xdr}`,
}));

import { FlowFiClient } from '../src/client.js';
import {
  applyFeeBuffer,
  buildCancelXdr,
  buildCloseXdr,
  buildCreateStreamXdr,
  buildTopUpXdr,
  buildWithdrawXdr,
  simulateAndAssemble,
  StreamTransactionBuilder,
  validateStreamParams,
} from '../src/builder.js';
import { CustomSigner, KeypairSigner, FreighterSigner } from '../src/signers/index.js';

const CONFIG = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  contractId: 'CCONTRACT',
};

function mockRpc() {
  return {
    async simulateTransaction() {
      return {
        minResourceFee: '100',
        assembledTx: { toXDR: () => 'assembled:tx' },
      };
    },
    sent: [] as string[],
    async sendTransaction(xdr: string) {
      this.sent.push(xdr);
      return { transactionHash: 'hash-1', returnValue: 42n };
    },
    async getStream() {
      return null;
    },
    async getClaimableAmount() {
      return 10n;
    },
    async getStreamCount() {
      return 42n;
    },
    async getStreamIdForTx() {
      return 7n;
    },
  };
}

describe('applyFeeBuffer', () => {
  it('pads the simulated fee and rounds up', () => {
    expect(applyFeeBuffer(100n, 1.25)).toBe('125');
    expect(applyFeeBuffer(101n, 1.2)).toBe('122'); // 121.2 -> 122
  });

  it('rejects multipliers below 1', () => {
    expect(() => applyFeeBuffer(100n, 0.9)).toThrow();
  });
});

describe('transaction builders', () => {
  const base = {
    sourceAccount: 'GSOURCE',
    contractId: CONFIG.contractId,
    networkPassphrase: CONFIG.networkPassphrase,
  };

  it('builds create_stream without cliff', async () => {
    const xdr = await buildCreateStreamXdr(
      { sender: 'GS', recipient: 'GR', tokenAddress: 'CT', amount: 1000n, duration: 100 },
      base,
    );
    expect(xdr).toContain('create_stream');
  });

  it('builds cliff variant when cliffDuration is set', async () => {
    const xdr = await buildCreateStreamXdr(
      { sender: 'GS', recipient: 'GR', tokenAddress: 'CT', amount: 1000n, duration: 100, cliffDuration: 10 },
      base,
    );
    expect(xdr).toContain('create_stream_with_cliff');
  });

  it('builds withdraw / top-up / cancel / close envelopes', async () => {
    expect(await buildWithdrawXdr(1n, 'GR', base)).toContain('withdraw');
    expect(await buildTopUpXdr(1n, 'GS', 5n, base)).toContain('top_up_stream');
    expect(await buildCancelXdr(1n, 'GS', base)).toContain('cancel_stream');
    expect(await buildCloseXdr(1n, 'GS', base)).toContain('close_stream');
  });

  it('simulateAndAssemble attaches footprint and pads fees', async () => {
    const rpcClient = mockRpc();
    const out = await simulateAndAssemble({
      unsignedXdr: 'unsigned:withdraw',
      networkPassphrase: CONFIG.networkPassphrase,
      rpcUrl: CONFIG.rpcUrl,
      feeBufferMultiplier: 1.25,
      rpcClient,
    });
    expect(out.assembledXdr).toBe('assembled:tx');
    expect(out.resourceFee).toBe('125');
  });

  it('simulateAndAssemble surfaces simulation errors', async () => {
    const failing = { simulateTransaction: async () => ({ error: 'bad footprint' }) };
    await expect(
      simulateAndAssemble({
        unsignedXdr: 'unsigned:x',
        networkPassphrase: CONFIG.networkPassphrase,
        rpcUrl: CONFIG.rpcUrl,
        rpcClient: failing,
      }),
    ).rejects.toThrow(/simulation failed/);
  });
});

describe('signers', () => {
  it('CustomSigner delegates to the callback', async () => {
    const signer = new CustomSigner('GCUSTOM', async (xdr) => `signed:${xdr}`);
    expect(signer.getPublicKey()).toBe('GCUSTOM');
    expect(await signer.signTransaction('env')).toBe('signed:env');
  });

  it('KeypairSigner rejects non-secret input', () => {
    expect(() => new KeypairSigner('GNOTSECRET')).toThrow();
  });

  it('KeypairSigner derives a public key', async () => {
    const signer = new KeypairSigner('SSECRET123');
    expect(await signer.getPublicKey()).toContain('G');
  });

  it('FreighterSigner works in the browser shim', async () => {
    const signer = new FreighterSigner();
    expect(await signer.getPublicKey()).toBe('GFREIGHTER');
    expect(await signer.signTransaction('env')).toContain('signed:');
  });
});

describe('FlowFiClient', () => {
  let rpcClient: ReturnType<typeof mockRpc>;

  beforeEach(() => {
    rpcClient = mockRpc();
  });

  it('creates a stream in 3 lines via an injected signer', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    const signer = new CustomSigner('GSENDER', async (xdr) => `signed:${xdr}`);
    const res = await client.createStream(
      { sender: 'GSENDER', recipient: 'GRECIP', tokenAddress: 'CTOKEN', amount: 1000n, duration: 100 },
      signer,
    );
    // The ID is the `create_stream` return value carried by the submission (#1977).
    expect(res.streamId).toBe(42n);
    expect(res.transactionHash).toBe('hash-1');
    expect(rpcClient.sent[0]).toContain('signed:');
  });

  it('falls back to resolving the stream ID from the hash when the submission has none', async () => {
    const shim = mockRpc();
    shim.sendTransaction = async function (xdr: string) {
      this.sent.push(xdr);
      return { transactionHash: 'hash-2' } as { transactionHash: string; returnValue: bigint };
    };
    const client = new FlowFiClient(CONFIG, { rpcClient: shim });
    const signer = new CustomSigner('GSENDER', async (xdr) => `signed:${xdr}`);
    const res = await client.createStream(
      { sender: 'GSENDER', recipient: 'GRECIP', tokenAddress: 'CTOKEN', amount: 1000n, duration: 100 },
      signer,
    );
    expect(res.streamId).toBe(7n);
  });

  it('validates create params', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    const signer = new CustomSigner('GS', async (x) => x);
    await expect(
      client.createStream({ sender: 'GS', recipient: 'GR', tokenAddress: 'CT', amount: 0n, duration: 10 }, signer),
    ).rejects.toThrow();
    await expect(
      client.createStream({ sender: 'GS', recipient: 'GR', tokenAddress: 'CT', amount: 10n, duration: 0 }, signer),
    ).rejects.toThrow();
  });

  it('batchWithdraw submits a single atomic batch_withdraw transaction', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    const signer = new CustomSigner('GRECIP', async (x) => `signed:${x}`);
    const out = await client.batchWithdraw([1n, 2n], signer);
    expect(out).toHaveLength(2);
    expect(rpcClient.sent).toHaveLength(1);
  });

  it('topUp / cancel / close submit signed envelopes', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    const signer = new CustomSigner('GS', async (x) => `signed:${x}`);
    await expect(client.topUpStream(1n, 5n, signer)).resolves.toMatchObject({ transactionHash: 'hash-1' });
    await expect(client.cancelStream(1n, signer)).resolves.toMatchObject({ transactionHash: 'hash-1' });
    await expect(client.closeStream(1n, signer)).resolves.toMatchObject({ transactionHash: 'hash-1' });
    await expect(client.topUpStream(1n, 0n, signer)).rejects.toThrow();
  });

  it('reads stream + claimable without signing', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    expect(await client.getStream(1n)).toBeNull();
    expect(await client.getClaimableAmount(1n)).toBe(10n);
  });

  it('reads the stream count without signing (#421)', async () => {
    const client = new FlowFiClient(CONFIG, { rpcClient });
    expect(await client.getStreamCount()).toBe(42n);
  });

  it('requires constructor config', () => {
    expect(() => new FlowFiClient({ rpcUrl: '', networkPassphrase: '', contractId: '' })).toThrow();
  });

  it('throws a helpful error for an unrecognised network passphrase', () => {
    expect(
      () =>
        new FlowFiClient(
          { ...CONFIG, networkPassphrase: 'Test SDF Network;September 2015' },
          { rpcClient },
        ),
    ).toThrow(/Unrecognised network passphrase[\s\S]*Did you mean/);
  });

  it('accepts official passphrases without warnings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const passphrase of [
      'Public Global Stellar Network ; September 2015',
      'Test SDF Network ; September 2015',
      'Test SDF Future Network ; October 2022',
      'Standalone Network ; February 2017',
    ]) {
      expect(
        () => new FlowFiClient({ ...CONFIG, networkPassphrase: passphrase }, { rpcClient }),
      ).not.toThrow();
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('allows opting out of the check for custom networks', () => {
    expect(
      () =>
        new FlowFiClient(
          { ...CONFIG, networkPassphrase: 'My Private Network ; 2026', allowCustomNetworkPassphrase: true },
          { rpcClient },
        ),
    ).not.toThrow();
  });
});

describe('StreamTransactionBuilder & validateStreamParams (#1659)', () => {
  const base = {
    sourceAccount: 'GSOURCE',
    contractId: CONFIG.contractId,
    networkPassphrase: CONFIG.networkPassphrase,
  };

  it('builds transaction using static StreamTransactionBuilder.createStream with timestamps', async () => {
    const xdr = await StreamTransactionBuilder.createStream(
      {
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 1000n,
        startTime: 1000,
        stopTime: 2000,
      },
      base,
    );
    expect(xdr).toContain('create_stream');
  });

  it('builds cliff transaction using StreamTransactionBuilder instance', async () => {
    const builder = new StreamTransactionBuilder(base);
    const xdr = await builder.createStream({
      sender: 'GS',
      recipient: 'GR',
      tokenAddress: 'CT',
      depositAmount: 1000n,
      startTime: 1000,
      stopTime: 2000,
      cliffTime: 1200,
    });
    expect(xdr).toContain('create_stream_with_cliff');
  });

  it('throws when depositAmount <= 0n', () => {
    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 0n,
        startTime: 100,
        stopTime: 200,
      }),
    ).toThrow(/depositAmount must be greater than 0/);

    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: -50n,
        startTime: 100,
        stopTime: 200,
      }),
    ).toThrow(/depositAmount must be greater than 0/);
  });

  it('throws when stopTime <= startTime', () => {
    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 100n,
        startTime: 200,
        stopTime: 100,
      }),
    ).toThrow(/stopTime must be greater than startTime/);

    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 100n,
        startTime: 100,
        stopTime: 100,
      }),
    ).toThrow(/stopTime must be greater than startTime/);
  });

  it('throws when cliffTime is before startTime or after stopTime', () => {
    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 100n,
        startTime: 100,
        stopTime: 200,
        cliffTime: 50,
      }),
    ).toThrow(/cliffTime cannot be before startTime/);

    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        depositAmount: 100n,
        startTime: 100,
        stopTime: 200,
        cliffTime: 250,
      }),
    ).toThrow(/cliffTime cannot be after stopTime/);
  });

  it('validates duration and cliffDuration when used', () => {
    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        amount: 100n,
        duration: 0,
      }),
    ).toThrow(/duration must be > 0/);

    expect(() =>
      validateStreamParams({
        sender: 'GS',
        recipient: 'GR',
        tokenAddress: 'CT',
        amount: 100n,
        duration: 100,
        cliffDuration: 150,
      }),
    ).toThrow(/cliffDuration must satisfy/);
  });
});

