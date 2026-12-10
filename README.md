# MintyVault

[![CI](https://github.com/Nilupul-byte/minty-vault/actions/workflows/ci.yml/badge.svg)](https://github.com/Nilupul-byte/minty-vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

**Non-custodial "Smart Wallets" for chat trading on Bitcoin Cash**, written in [CashScript](https://cashscript.org). A trading bot (Minty, on Telegram) can buy and sell for the user inside limits that the blockchain enforces, but it can never take the money: funds can only go back to the user, stay in the wallet, or go into DEX pools in exchange for tokens. The user can always withdraw everything **without any key and without Minty**.

> [!WARNING]
> **Early release, not externally audited.** These contracts run on Bitcoin Cash mainnet behind [@BCHMintyBot](https://t.me/BCHMintyBot). An [internal review](docs/INTERNAL-REVIEW.md) has been done; an external audit has not. Only deposit what you can afford to lose. Reports are welcome: see [SECURITY.md](SECURITY.md).

**Current version: v1.4** (`contracts/MintyVault.cash`, `contracts/MintyVaultState.cash`, `contracts/MintyOrder.cash`), compiled and run with **CashScript 0.14.0** (cashc and the SDK on the same version), BCH 2026 VM rules.

---

## What the contracts guarantee

| | Enforced by the chain |
|---|---|
| **Funds can't be stolen with the trading key** | Every spend of a wallet coin either pays the owner's fixed address, returns to the wallet, or is a trade whose output must come back to the wallet. |
| **Losses are capped** | Per trade: at most `maxTradeLossSats` of BCH leaves the coin. Per time window: at most `maxLossPerWindowSats` and `maxTradesPerWindow`, tracked in a state NFT that every trade must update exactly. |
| **Sells are capped** | At most `maxSellBps` of a token coin per trade. |
| **Only allowed tokens** | Buys must prove the token is on a Merkle allowlist, unless the wallet was created with "any token". Fungible tokens only. |
| **The clock can't be faked** | The budget window uses the transaction locktime, which the network only accepts once median-time-past reaches it. |
| **Always recoverable** | `withdraw()` needs no signature: anyone can trigger it, but coins can only go to the owner's address. A rescue file and an on-chain parameter backup let the owner find and empty their wallet with nothing but this repo. |
| **Atomic multi-pool trades** | One trade can fill across up to 10 DEX pools (Cauldron and Guanaco); if any pool's rule fails, nothing fills. |

## How it works

Each wallet is two contracts:

- **`MintyVault`** holds the coins. Functions: `trade`, `withdraw` (keyless), `withdrawSome` (partial withdrawal, trading key), `merge` (trading key).
- **`MintyVaultState`** holds one mutable NFT, minted once at wallet creation, that records the rolling budget: `windowStart | spent | count`. Every trade must spend it and write back exactly the updated budget. Since only one NFT exists, only one wallet coin can trade per transaction.

A trade transaction looks like this:

```
inputs                         outputs
0 .. k-1   DEX pools           0 .. k-1   pools (new reserves)
k          wallet coin         k          wallet coin
k+1        state NFT           k+1        state NFT (budget updated)
                               k+2        optional BCH change back to the wallet
                               …          optional platform fee, then Guanaco protocol fees
```

The full specification (parameters, every rule, the layout and why pools come first) is in **[DESIGN.md](DESIGN.md)**. Version history: [CHANGELOG.md](CHANGELOG.md).

## Trust model and limits

What a **stolen trading key** can and can't do:

| Can | Can't |
|---|---|
| Make bad trades within the per-trade and per-window caps, e.g. buy a worthless token or sell tokens into a pool it controls | Send funds to any other address |
| Split a coin with `withdrawSome` (the money still only goes to the owner or back into the wallet) | Exceed the caps, fake the clock, or rewrite the budget |
| Merge coins (fee capped) | Stop the owner from withdrawing with `withdraw()` |

Known limits (details in [docs/INTERNAL-REVIEW.md](docs/INTERNAL-REVIEW.md)):

- **No price floor on token sells.** A key holder can sell tokens cheaply into a pool it controls. The BCH budget doesn't see that; only `maxSellBps` and the trade count bound it.
- **Fee griefing on withdrawals:** anyone can trigger `withdraw()` and keep up to `maxWithdrawFee` per coin as the network fee. The funds still reach the owner.
- **Immutable NFTs with an empty commitment** are indistinguishable from fungible coins to introspection, so a withdrawal can't detect one being dropped. The trading flow never buys NFTs.
- **The owner's address and limits are fixed forever** (they are part of the wallet's address). Changing them means making a new wallet.

## Getting started

Requires Node.js 20+.

```sh
npm ci
npm test            # 180 tests, every transaction verified in the BCH 2026 VM
npm run mutate      # delete each contract check in turn: a test must fail (about 2 min)
npm run typecheck
npm run verify      # recompile the contracts and check they match the committed artifacts
```

### Verify the contracts yourself

`npm run verify` recompiles every `.cash` file with the pinned compiler and checks bytecode, ABI, compiler options and embedded source against `contracts/*.json`, byte for byte. It prints a SHA-256 fingerprint of each contract's bytecode:

```
OK   MintyOrder       bytecode sha256 abd557beda1a9326a97aa50b3d59f922b52150f576cbdbbff5cb361974c58102
OK   MintyVault       bytecode sha256 07c5dc3ea10e9f18a8d736539fa6a74315444ecba8b92180318ede5192b1c7dd
OK   MintyVaultState  bytecode sha256 4dcd5ae3e7dc4fa9665dcafe7a6d248a43f60c3b867eb842f27e27974135b00b
```

A wallet's address is a P2SH32 hash of this bytecode plus its parameters. A rescue file includes the full redeem script; `verifyRescueFile` (and the rescue tool, before it sends anything) rebuilds it from the parameters and checks it matches the wallet's address.

## Rescue: get your funds out without Minty

You need either the rescue file Minty gave you when the wallet was created, or just your withdrawal address.

```sh
npm ci
npm run rescue -- rescue.json --network chipnet                # dry run: shows what it would send
npm run rescue -- rescue.json --network chipnet --broadcast    # sends everything to your withdrawal address

# Lost the file? Rebuild your wallets from the chain alone:
npm run rescue -- --find <your withdrawal address> --operator <Minty's operator address> --network chipnet --broadcast
```

For a mainnet wallet, use `--network mainnet`.

No key is involved: the contract only allows the coins to go to your address. Any Bitcoin Cash tool that can spend a P2SH32 coin can do the same; the rescue file includes the redeem script and the exact unlocking recipe.

## Using the library

The TypeScript in `src/` builds every transaction the bot sends. A trade, in short:

```ts
import { buildTrade, walletContracts } from './src/wallet.js';
import { bestRoute } from './src/router.js';

const route = bestRoute(pools, 'buy', 1_000_000n);                // pools: Cauldron + Guanaco coins read from the chain
const t = buildTrade({
  provider, params, contracts: walletContracts(params, provider),
  vaultUtxo, stateUtxo, side: 'buy', minOut,
  legs: route!.legs.map(l => ({ pool: l.pool, amount: l.amount })),
  tradingSigner, allowlist, locktime: medianTimePast - 1,
});
// t.tx has already passed the BCH VM; broadcast t.tx.build()
```

Builders refuse anything that would break a contract rule (caps, dust, the budget) and refuse fee rates above 5 sats/byte.

## Repository layout

| Path | What |
|---|---|
| `contracts/` | `MintyVault.cash`, `MintyVaultState.cash`, `MintyOrder.cash` and their compiled artifacts |
| `src/wallet.ts` | Wallet creation (with the on-chain parameter backup), trades, withdrawals, merge, budget math, VM check |
| `src/order.ts` | On-chain limit orders (`MintyOrder`): place, fill, cancel, keyless refund |
| `src/pools.ts` | Cauldron V2 and Guanaco pool scripts, exact quotes |
| `src/router.ts` | Best single pool vs split |
| `src/discovery.ts` | Pool discovery (indexer + chain scan) |
| `src/rescue.ts`, `scripts/rescue.ts` | Rescue file, chain-only recovery, rescue CLI |
| `src/allowlist.ts` | Merkle allowlist |
| `scripts/verify.ts` | Reproducible-build check |
| `scripts/mutate.ts` | Mutation test of the contracts (`scripts/mutate-allow.json`: the few checks that are provably redundant, and why) |
| `scripts/chipnet-*.ts`, `scripts/route.ts` | Chipnet test tooling; a read-only mainnet routing demo |
| `test/` | Test suites; `test/fixtures/guanaco-mainnet.json` holds the 23 real Guanaco pool scripts |
| `DESIGN.md`, `CHANGELOG.md`, `docs/` | Specification, version history, internal review, design log |

## Testing

- **Every transaction runs in the BCH 2026 VM** (libauth): wallet, pools and state NFT scripts together. Negative tests assert which input must fail.
- **One attack per contract rule** (`test/rules.test.ts`): an honest transaction that passes, and an attack that breaks exactly that rule, built and signed from scratch with the trading key (what a thief holding it could send). It must fail at the input that owns the rule.
- **Mutation testing** (`npm run mutate`, runs in CI): each `require()` in the contracts is deleted in turn and the contract recompiled; some test must then fail. 71 of 76 checks are caught; the other 5 are provably redundant (each is listed with the reason in `scripts/mutate-allow.json`), and any new uncaught check fails CI.
- **Real pool scripts:** a trade through each of the 23 Guanaco scripts found on mainnet, plus tightness checks (one token too many, or one protocol sat too few, must fail).
- **Property-based fuzzing** (fast-check): honest trades through 1-3 random pools are valid, conserve tokens and record the exact budget; any diversion, forged budget or redirected withdrawal is refused.
- **Chains on `MockNetworkProvider`:** routed buy, buy, sell, then keyless withdraw, each built from the mock chain's UTXO set.
- Chipnet runs for every version are recorded in [CHANGELOG.md](CHANGELOG.md).

## Related

The Telegram bot and the signing service that use these contracts live in [minty-telegram](https://github.com/Nilupul-byte/minty-telegram). The signer is the only process holding a trading key, and it gives every wallet its own key.

## License

[MIT](LICENSE)
