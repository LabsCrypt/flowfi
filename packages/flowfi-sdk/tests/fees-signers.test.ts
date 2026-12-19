import { describe, expect, it, vi } from 'vitest';
import {
  Account,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { applyFeeBuffer, simulateAndAssemble } from '../src/builder.js';
import { FreighterSigner, KeypairSigner } from '../src/signers/index.js';

const requestAccess = vi.fn();
vi.mock('@stellar/freighter-api', () => ({
  requestAccess: () => requestAccess(),
  signTransaction: async (xdrString: string) => xdrString,
}));

const CONTRACT_ID = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
const source = Keypair.random();

/** An unsigned single-operation Soroban invocation, as the SDK's builders produce. */
function unsignedInvocation(fee = '100') {
  return new TransactionBuilder(new Account(source.publicKey(), '1'), {
    fee,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(CONTRACT_ID).call('withdraw'))
    .setTimeout(30)
    .build();
}

/** A raw (JSON-RPC shaped) successful simulation with the given minimum resource fee. */
function rawSimulation(minResourceFee: number) {
  return {
    id: '1',
    latestLedger: 100,
    minResourceFee: String(minResourceFee),
    transactionData: new SorobanDataBuilder().setResourceFee(minResourceFee).build().toXDR('base64'),
    results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR('base64') }],
    cost: { cpuInsns: '0', memBytes: '0' },
    events: [],
  };
}

/** The resource fee and total fee of an assembled envelope. */
function feesOf(envelopeXdr: string) {
  const tx = TransactionBuilder.fromXDR(envelopeXdr, Networks.TESTNET);
  // stellar-sdk 17 exposes XDR fields as properties.
  const envelope = tx.toEnvelope() as unknown as {
    value: { tx: { ext: { type: string; value: { resourceFee: bigint | number | string } } } };
  };
  const ext = envelope.value.tx.ext;
  expect(ext.type).toBe('sorobanData');
  return {
    resourceFee: BigInt(ext.value.resourceFee),
    totalFee: BigInt(tx.fee),
  };
}

describe('applyFeeBuffer (#1979)', () => {
  it('keeps every digit above Number.MAX_SAFE_INTEGER', () => {
    const min = 2n ** 60n + 1n; // 1_152_921_504_606_846_977
    // 1.25 × min = 1_441_151_880_758_558_721.25, rounded up.
    expect(applyFeeBuffer(min, 1.25)).toBe('1441151880758558722');
  });

  it('rounds up and leaves an exact product alone', () => {
    expect(applyFeeBuffer(100n, 1.25)).toBe('125');
    expect(applyFeeBuffer(101n, 1.2)).toBe('122');
    expect(applyFeeBuffer(1_000n, 1)).toBe('1000');
    expect(applyFeeBuffer(0n, 2)).toBe('0');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.99, -1])(
    'rejects a multiplier of %s',
    (multiplier) => {
      expect(() => applyFeeBuffer(100n, multiplier)).toThrow(/finite number >= 1/);
    },
  );

  it('rejects a negative fee', () => {
    expect(() => applyFeeBuffer(-1n, 1.25)).toThrow(/must not be negative/);
  });
});

describe('simulateAndAssemble applies the buffered fee (#1979)', () => {
  it('writes the buffered resourceFee into the assembled envelope', async () => {
    const tx = unsignedInvocation('100');
    const rpcClient = { simulateTransaction: vi.fn().mockResolvedValue(rawSimulation(1_000)) };

    const out = await simulateAndAssemble({
      unsignedXdr: tx.toXDR(),
      networkPassphrase: Networks.TESTNET,
      rpcUrl: 'https://soroban-testnet.stellar.org',
      feeBufferMultiplier: 1.25,
      rpcClient,
    });

    expect(out.resourceFee).toBe('1250');
    expect(out.assembledXdr).not.toBe(tx.toXDR());
    const fees = feesOf(out.assembledXdr);
    expect(fees.resourceFee).toBe(1_250n);
    // The classic fee of 100 plus the buffered resource fee.
    expect(fees.totalFee).toBe(1_350n);
  });

  it('uses the default 25% buffer when none is given', async () => {
    const rpcClient = { simulateTransaction: vi.fn().mockResolvedValue(rawSimulation(4_000)) };

    const out = await simulateAndAssemble({
      unsignedXdr: unsignedInvocation().toXDR(),
      networkPassphrase: Networks.TESTNET,
      rpcUrl: 'https://soroban-testnet.stellar.org',
      rpcClient,
    });

    expect(feesOf(out.assembledXdr).resourceFee).toBe(5_000n);
    expect(out.resourceFee).toBe('5000');
  });
});

describe('KeypairSigner network passphrase (#1983)', () => {
  const secret = Keypair.random().secret();

  it('refuses to sign without a network passphrase instead of assuming Testnet', async () => {
    const signer = new KeypairSigner(secret);

    await expect(signer.signTransaction(unsignedInvocation().toXDR())).rejects.toThrow(
      /networkPassphrase is required/,
    );
  });

  it('signs for the passphrase passed per call', async () => {
    const signer = new KeypairSigner(secret);
    const signed = await signer.signTransaction(unsignedInvocation().toXDR(), {
      networkPassphrase: Networks.TESTNET,
    });

    expect(TransactionBuilder.fromXDR(signed, Networks.TESTNET).signatures).toHaveLength(1);
  });

  it('signs for the passphrase given to the constructor', async () => {
    const unsigned = unsignedInvocation().toXDR();
    const signer = new KeypairSigner(secret, Networks.TESTNET);

    const signed = await signer.signTransaction(unsigned);

    // Ed25519 signatures are deterministic: signing for Testnet directly gives
    // the same envelope, and signing for another network would not.
    const expected = TransactionBuilder.fromXDR(unsigned, Networks.TESTNET);
    expected.sign(Keypair.fromSecret(secret));
    expect(signed).toBe(expected.toXDR());
    const otherNetwork = TransactionBuilder.fromXDR(unsigned, Networks.PUBLIC);
    otherNetwork.sign(Keypair.fromSecret(secret));
    expect(signed).not.toBe(otherNetwork.toXDR());
  });
});

describe('FreighterSigner.getPublicKey (#1983)', () => {
  it('surfaces the error requestAccess returns', async () => {
    requestAccess.mockResolvedValueOnce({ error: 'User declined access' });

    await expect(new FreighterSigner().getPublicKey()).rejects.toThrow(
      'FreighterSigner: requestAccess failed: User declined access',
    );
  });

  it('reads the message of an error object', async () => {
    requestAccess.mockResolvedValueOnce({ address: '', error: { message: 'Freighter is locked' } });

    await expect(new FreighterSigner().getPublicKey()).rejects.toThrow(/Freighter is locked/);
  });

  it('returns the address when access is granted', async () => {
    requestAccess.mockResolvedValueOnce({ address: 'GADDRESS' });

    await expect(new FreighterSigner().getPublicKey()).resolves.toBe('GADDRESS');
  });
});
