// v1.3 withdrawSome(): withdraw an exact amount, the rest stays in the wallet.
// Every tx runs in the BCH 2026 VM; the attacks are hand-edited transactions.
import { describe, it, expect } from 'vitest';
import { MockNetworkProvider, SignatureTemplate, TransactionBuilder, type Utxo } from 'cashscript';
import { binToHex, createVirtualMachineBch2026, decodeTransaction, encodeCashAddress, hash160, hexToBin, secp256k1, type Transaction } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../src/allowlist.js';
import { buildGenesis, buildWithdrawAmount, spendable, DUST_TOKEN, TOKEN_COIN_SATS, type WalletBase } from '../src/wallet.js';
import { unchecked } from './unchecked.js';

const vm = createVirtualMachineBch2026();
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { pub, signer: new SignatureTemplate(priv), pkh: hash160(pub) };
};
const USER = key(0x11), MINTY = key(0x22), THIEF = key(0x44), OP = key(0x55);
const TOKEN = 'a1'.repeat(32);
const USER_LOCK = hexToBin(`76a914${binToHex(USER.pkh)}88ac`);
const THIEF_LOCK = hexToBin(`76a914${binToHex(THIEF.pkh)}88ac`);
let n = 0;
const fakeTxid = () => (++n).toString(16).padStart(64, '0');
const BASE: WalletBase = {
  withdrawLockingBytecode: USER_LOCK, tradingKey: MINTY.pub, allowlistRoot: allowlistRoot([TOKEN]), allowAnyToken: false,
  maxTradeLossSats: 1_000_000n, maxSellBps: 10_000n, maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
  maxLossPerWindowSats: 5_000_000n, maxTradesPerWindow: 50n, windowSeconds: 86_400n,
};
const provider = new MockNetworkProvider({ vmTarget: 'BCH_2026_05' });
const g = buildGenesis({ provider, base: BASE, operatorUtxo: { txid: fakeTxid(), vout: 0, satoshis: 100_000n }, operatorSigner: OP.signer, operatorAddress: (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: OP.pkh }) as { address: string }).address });
const W = { provider, params: g.params, contracts: g.contracts };
const coin = (sats: bigint, token?: Utxo['token']): Utxo => ({ txid: fakeTxid(), vout: 0, satoshis: sats, ...(token ? { token } : {}) });
const tok = (amount: bigint) => ({ category: TOKEN, amount });

const sources = (coins: Utxo[]) => coins.map(u => ({
  lockingBytecode: W.contracts.fundLockingBytecode, valueSatoshis: u.satoshis,
  ...(u.token ? { token: { category: hexToBin(u.token.category), amount: u.token.amount, ...(u.token.nft ? { nft: { capability: u.token.nft.capability, commitment: hexToBin(u.token.nft.commitment) } } : {}) } } : {}),
}));
const run = (tx: Transaction | string, coins: Utxo[]) => {
  const t = typeof tx === 'string' ? decodeTransaction(hexToBin(tx)) : tx;
  if (typeof t === 'string') return t;
  const r = vm.verify({ transaction: t, sourceOutputs: sources(coins) });
  return r === true ? true : String(r);
};
const decode = (hex: string) => { const t = decodeTransaction(hexToBin(hex)); if (typeof t === 'string') throw new Error(t); return t; };
const plan = (utxos: Utxo[], what: Parameters<typeof buildWithdrawAmount>[0]['what'], signer = MINTY.signer) =>
  buildWithdrawAmount({ ...W, utxos, what, tradingSigner: signer });

describe('withdraw an amount (honest)', () => {
  it('part of one BCH coin: the user gets exactly the amount, the rest stays in the wallet', () => {
    const c = coin(1_000_000n);
    const p = plan([c], { sats: 250_000n });
    expect(run(p.tx.build(), [c])).toBe(true);
    const tx = decode(p.tx.build());
    expect(binToHex(tx.outputs[0].lockingBytecode)).toBe(binToHex(USER_LOCK));
    expect(tx.outputs[0].valueSatoshis).toBe(250_000n);
    expect(binToHex(tx.outputs[1].lockingBytecode)).toBe(binToHex(W.contracts.fundLockingBytecode));
    expect(tx.outputs[1].valueSatoshis).toBe(1_000_000n - 250_000n - p.fee);
    expect(p.sentSats).toBe(250_000n);
  });

  it('an amount spanning coins: whole coins first, then one split coin', () => {
    const cs = [coin(300_000n), coin(200_000n), coin(100_000n)];
    const p = plan(cs, { sats: 450_000n });
    const tx = decode(p.tx.build());
    expect(tx.inputs.length).toBe(2); // 300k whole + 200k split
    expect(run(p.tx.build(), cs.slice(0, 2))).toBe(true);
    expect(tx.outputs[0].valueSatoshis + tx.outputs[1].valueSatoshis).toBe(450_000n);
  });

  it('exactly the whole of some coins: no split, the fee comes out of the first one', () => {
    const cs = [coin(300_000n), coin(200_000n)];
    const p = plan(cs, { sats: 500_000n });
    expect(run(p.tx.build(), cs)).toBe(true);
    expect(p.sentSats).toBe(500_000n - p.fee);
    expect(p.rest).toBeUndefined();
  });

  it('part of a token holding: tokens split exactly, the coin keeps its BCH minus the fee', () => {
    const c = coin(TOKEN_COIN_SATS, tok(10_000n));
    const p = plan([c], { category: TOKEN, tokens: 2_500n });
    expect(run(p.tx.build(), [c])).toBe(true);
    const tx = decode(p.tx.build());
    expect(tx.outputs[0].token!.amount).toBe(2_500n);
    expect(tx.outputs[0].valueSatoshis).toBe(DUST_TOKEN);
    expect(tx.outputs[1].token!.amount).toBe(7_500n);
    expect(p.rest!.token!.amount).toBe(7_500n);
  });
});

describe('withdraw an amount: refusals', () => {
  it('more than the wallet holds', () => {
    expect(() => plan([coin(100_000n)], { sats: 200_000n })).toThrow(/holds only/);
    expect(() => plan([coin(TOKEN_COIN_SATS, tok(5n))], { category: TOKEN, tokens: 6n })).toThrow(/holds only/);
  });
  it('below dust, or leaving dust behind', () => {
    expect(() => plan([coin(100_000n)], { sats: 100n })).toThrow(/smallest/);
    expect(() => plan([coin(100_000n)], { sats: 99_800n })).toThrow(/dust/);
  });
  it('BCH withdrawals never touch token coins (and the reverse)', () => {
    expect(() => plan([coin(TOKEN_COIN_SATS, tok(5n))], { sats: 1_000n })).toThrow(/holds only 0/);
    expect(() => plan([coin(500_000n)], { category: TOKEN, tokens: 1n })).toThrow(/holds only 0/);
  });
});

describe('withdrawSome: the covenant refuses every diversion', () => {
  const c = coin(1_000_000n);
  const honest = () => decode(plan([c], { sats: 250_000n }).tx.build());

  it('the rest sent to a thief instead of back into the wallet', () => {
    const tx = honest();
    tx.outputs[1].lockingBytecode = THIEF_LOCK;
    expect(run(tx, [c])).toMatch(/input index 0/);
  });
  it('the withdrawal sent to a thief instead of the user', () => {
    const tx = honest();
    tx.outputs[0].lockingBytecode = THIEF_LOCK;
    expect(run(tx, [c])).toMatch(/input index 0/);
  });
  it('a fee above the cap (BCH burned)', () => {
    const tx = honest();
    tx.outputs[1].valueSatoshis -= DEFAULT_MAX_WITHDRAW_FEE;
    expect(run(tx, [c])).toMatch(/input index 0/);
  });
  it('tokens burned or moved to another category', () => {
    const t = coin(TOKEN_COIN_SATS, tok(10_000n));
    const p = plan([t], { category: TOKEN, tokens: 2_500n });
    const burn = decode(p.tx.build());
    burn.outputs[1].token!.amount -= 1n;
    expect(run(burn, [t])).not.toBe(true);
    const keepAll = decode(p.tx.build());
    keepAll.outputs[0].token = undefined; // user gets no tokens, all "kept"... amounts no longer add up
    expect(run(keepAll, [t])).not.toBe(true);
  });
  it('signed by anyone but the trading key', () => {
    expect(run(plan([c], { sats: 250_000n }, THIEF.signer).tx.build(), [c])).toMatch(/input index 0/);
  });
  it('a NFT coin cannot be split', () => {
    const nft = coin(2_000n, { category: TOKEN, amount: 0n, nft: { capability: 'mutable', commitment: 'ab' } });
    const tb = new TransactionBuilder({ provider, allowImplicitFungibleTokenBurn: true })
      .addInput(spendable(nft, W.contracts.fund.lockingBytecode), W.contracts.fund.unlock.withdrawSome(MINTY.signer))
      .addOutput({ to: USER_LOCK, amount: 800n, token: { category: TOKEN, amount: 0n, nft: { capability: 'mutable', commitment: 'ab' } } })
      .addOutput({ to: W.contracts.fund.tokenAddress, amount: 800n });
    expect(run(unchecked(tb), [nft])).toMatch(/input index 0/);
  });
});
