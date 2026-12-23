/**
 * Argument encoding against the real `@stellar/stellar-sdk` (#1978).
 *
 * Every builder must hand `Contract.call` `xdr.ScVal`s typed to match the
 * `stream_contract` signatures. Raw address strings cannot be serialized, so
 * these tests build each envelope with the real SDK, decode it again and check
 * the ScVal type of every argument.
 */
import { describe, it, expect } from 'vitest';
import {
  Address,
  Keypair,
  Networks,
  StrKey,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import * as sdk from '@stellar/stellar-sdk';
import {
  buildCancelXdr,
  buildCloseXdr,
  buildContractCallXdr,
  buildCreateStreamXdr,
  buildTopUpXdr,
  buildWithdrawXdr,
  encodeMethodArgs,
  type ScValCodecs,
} from '../src/builder.js';

const SENDER = Keypair.random().publicKey();
const RECIPIENT = Keypair.random().publicKey();
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));

const build = {
  sourceAccount: SENDER,
  contractId: CONTRACT_ID,
  networkPassphrase: Networks.TESTNET,
};

const codecs = sdk as unknown as ScValCodecs;

/** The parts of a decoded v1 envelope these tests read. */
interface DecodedInvocation {
  v1: {
    tx: {
      operations: Array<{
        body: {
          invokeHostFunctionOp: {
            hostFunction: {
              invokeContract: {
                contractAddress: Parameters<typeof Address.fromScAddress>[0];
                functionName: { toString(): string };
                args: xdr.ScVal[];
              };
            };
          };
        };
      }>;
    };
  };
}

/** Decode an envelope and return the invoked contract, function name and args. */
function decodeInvocation(envelope: string) {
  const decoded = xdr.TransactionEnvelope.fromXDR(envelope, 'base64') as unknown as DecodedInvocation;
  const invoke = decoded.v1.tx.operations[0]!.body.invokeHostFunctionOp.hostFunction.invokeContract;
  return {
    contract: Address.fromScAddress(invoke.contractAddress).toString(),
    method: invoke.functionName.toString(),
    args: invoke.args,
  };
}

const typeOf = (v: xdr.ScVal) => (v as unknown as { type: string }).type;
const addressOf = (v: xdr.ScVal) => Address.fromScVal(v).toString();

describe('builders encode every argument as a typed ScVal', () => {
  it('create_stream: three addresses, an i128 amount and a u64 duration', async () => {
    const envelope = await buildCreateStreamXdr(
      {
        sender: SENDER,
        recipient: RECIPIENT,
        tokenAddress: TOKEN,
        amount: 1_000_000n,
        duration: 3600,
      },
      build,
    );

    const { contract, method, args } = decodeInvocation(envelope);
    expect(contract).toBe(CONTRACT_ID);
    expect(method).toBe('create_stream');
    expect(args.map(typeOf)).toEqual([
      'scvAddress',
      'scvAddress',
      'scvAddress',
      'scvI128',
      'scvU64',
    ]);
    expect(args.slice(0, 3).map(addressOf)).toEqual([SENDER, RECIPIENT, TOKEN]);
    expect(sdk.scValToNative(args[3]!)).toBe(1_000_000n);
    expect(sdk.scValToNative(args[4]!)).toBe(3600n);
  });

  it('create_stream_with_cliff: adds a u64 cliff duration', async () => {
    const envelope = await buildCreateStreamXdr(
      {
        sender: SENDER,
        recipient: RECIPIENT,
        tokenAddress: TOKEN,
        amount: 500n,
        duration: 100,
        cliffDuration: 10,
      },
      build,
    );

    const { method, args } = decodeInvocation(envelope);
    expect(method).toBe('create_stream_with_cliff');
    expect(args.map(typeOf)).toEqual([
      'scvAddress',
      'scvAddress',
      'scvAddress',
      'scvI128',
      'scvU64',
      'scvU64',
    ]);
    expect(sdk.scValToNative(args[5]!)).toBe(10n);
  });

  it.each([
    ['withdraw', () => buildWithdrawXdr(42n, RECIPIENT, build), RECIPIENT],
    ['cancel_stream', () => buildCancelXdr(42n, SENDER, build), SENDER],
    ['close_stream', () => buildCloseXdr(42n, SENDER, build), SENDER],
  ] as const)('%s: an address and a u64 stream id', async (name, make, who) => {
    const { method, args } = decodeInvocation(await make());

    expect(method).toBe(name);
    expect(args.map(typeOf)).toEqual(['scvAddress', 'scvU64']);
    expect(addressOf(args[0]!)).toBe(who);
    expect(sdk.scValToNative(args[1]!)).toBe(42n);
  });

  it('top_up_stream: an address, a u64 stream id and an i128 amount', async () => {
    const { method, args } = decodeInvocation(await buildTopUpXdr(9n, SENDER, 250n, build));

    expect(method).toBe('top_up_stream');
    expect(args.map(typeOf)).toEqual(['scvAddress', 'scvU64', 'scvI128']);
    expect(addressOf(args[0]!)).toBe(SENDER);
    expect(sdk.scValToNative(args[2]!)).toBe(250n);
  });

  it('batch_withdraw: an address and a Vec<u64> of stream ids', async () => {
    const envelope = await buildContractCallXdr({
      ...build,
      method: 'batch_withdraw',
      methodArgs: [RECIPIENT, [1n, 2n, 3n]],
    });

    const { args } = decodeInvocation(envelope);
    expect(args.map(typeOf)).toEqual(['scvAddress', 'scvVec']);
    expect((args[1] as unknown as { vec: xdr.ScVal[] }).vec.map(typeOf)).toEqual(['scvU64', 'scvU64', 'scvU64']);
    expect(sdk.scValToNative(args[1]!)).toEqual([1n, 2n, 3n]);
  });

  it('read-only calls take a single u64 stream id', async () => {
    for (const method of ['get_stream', 'get_claimable_amount']) {
      const envelope = await buildContractCallXdr({ ...build, method, methodArgs: [5n] });
      const { args } = decodeInvocation(envelope);
      expect(args.map(typeOf)).toEqual(['scvU64']);
    }
  });
});

describe('encodeMethodArgs', () => {
  it('returns only xdr.ScVal instances for a known method', () => {
    const out = encodeMethodArgs('create_stream', [SENDER, RECIPIENT, TOKEN, 1n, 60], codecs);

    expect(out).toHaveLength(5);
    for (const value of out) expect(value).toBeInstanceOf(xdr.ScVal);
  });

  it('passes through arguments that are already ScVals', () => {
    const preEncodedId = nativeToScVal(7n, { type: 'u64' });
    const preEncodedAddress = new Address(SENDER).toScVal();

    const out = encodeMethodArgs('cancel_stream', [preEncodedAddress, preEncodedId], codecs);

    expect(out[0]).toBe(preEncodedAddress);
    expect(out[1]).toBe(preEncodedId);
  });

  it('accepts Address instances as well as strings', () => {
    const [encoded] = encodeMethodArgs('withdraw', [new Address(RECIPIENT), 1n], codecs) as [
      xdr.ScVal,
    ];

    expect(addressOf(encoded)).toBe(RECIPIENT);
  });

  it('rejects a malformed address with a message naming the argument', () => {
    expect(() => encodeMethodArgs('withdraw', ['not-an-address', 1n], codecs)).toThrow(
      /withdraw: invalid argument 0 \(address\)/,
    );
  });

  it('rejects the wrong number of arguments', () => {
    expect(() => encodeMethodArgs('top_up_stream', [SENDER, 1n], codecs)).toThrow(
      'top_up_stream: expected 3 arguments, got 2',
    );
  });

  it('rejects a non-array id list for batch_withdraw', () => {
    expect(() => encodeMethodArgs('batch_withdraw', [RECIPIENT, 1n], codecs)).toThrow(
      /expected an array of stream ids/,
    );
  });

  it('leaves arguments of unknown methods untouched', () => {
    const args = ['raw', 1];
    expect(encodeMethodArgs('some_future_method', args, codecs)).toBe(args);
  });
});
