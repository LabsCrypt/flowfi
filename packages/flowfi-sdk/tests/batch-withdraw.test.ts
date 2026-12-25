import { describe, it, expect, vi } from 'vitest';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { randomBytes } from 'node:crypto';
import {
  FlowFiClient,
  KeypairSigner,
  MAX_BATCH_WITHDRAW,
  NETWORK_PASSPHRASES,
  buildBatchWithdrawXdr,
} from '../src/index.js';

const CONTRACT_ID = StrKey.encodeContract(randomBytes(32));

describe('FlowFiClient.batchWithdraw (#1980)', () => {
  it('fails fast when batch exceeds MAX_BATCH_WITHDRAW (30) before simulation', async () => {
    const signer = new KeypairSigner(Keypair.random().secret(), NETWORK_PASSPHRASES.testnet);
    const simulateTransaction = vi.fn();
    const client = new FlowFiClient(
      {
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: NETWORK_PASSPHRASES.testnet,
        contractId: CONTRACT_ID,
      },
      { rpcClient: { simulateTransaction, sendTransaction: vi.fn() } },
    );

    const tooMany = Array.from({ length: MAX_BATCH_WITHDRAW + 1 }, (_, i) => BigInt(i + 1));
    await expect(client.batchWithdraw(tooMany, signer)).rejects.toThrow(/30/);
    expect(simulateTransaction).not.toHaveBeenCalled();

    await expect(
      buildBatchWithdrawXdr(tooMany, await signer.getPublicKey(), {
        sourceAccount: await signer.getPublicKey(),
        contractId: CONTRACT_ID,
        networkPassphrase: NETWORK_PASSPHRASES.testnet,
      }),
    ).rejects.toThrow(/30/);
  });

  it('submits a single atomic batch_withdraw transaction and decodes Vec<(u64, i128)>', async () => {
    const signer = new KeypairSigner(Keypair.random().secret(), NETWORK_PASSPHRASES.testnet);
    const signSpy = vi.spyOn(signer, 'signTransaction').mockResolvedValue('SIGNED_BATCH_XDR');
    const simulateTransaction = vi.fn(async (tx: unknown) => ({
      assembledTx: tx,
      minResourceFee: '100',
    }));
    const sendTransaction = vi.fn(async () => ({
      transactionHash: 'batch-tx-hash',
      decodedReturnValue: [
        [1n, 500n],
        [2n, 1200n],
      ],
    }));

    const client = new FlowFiClient(
      {
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: NETWORK_PASSPHRASES.testnet,
        contractId: CONTRACT_ID,
      },
      { rpcClient: { simulateTransaction, sendTransaction } },
    );

    const results = await client.batchWithdraw([1n, 2n], signer);
    expect(simulateTransaction).toHaveBeenCalledTimes(1);
    expect(signSpy).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { streamId: 1n, amount: 500n, transactionHash: 'batch-tx-hash' },
      { streamId: 2n, amount: 1200n, transactionHash: 'batch-tx-hash' },
    ]);
  });
});
