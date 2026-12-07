# MintyVault design log (v0 to v1.3)

> Historical working notes, kept for reviewers who want the full reasoning and test runs behind each version. They describe superseded versions too. For the current design read `../../DESIGN.md`; for a summary of versions, `../../CHANGELOG.md`.

> **At the time of writing (2026-11-17), the current version was MintyVault v1.1** (superseded by v1.2 and v1.3, below) (`contracts/MintyVault.cash` + `contracts/MintyVaultState.cash`, code in `src/wallet.ts`). The v0 (per-coin cooldown) and v1 (no change coin) contracts and code were removed during development; the sections below about them are kept as history. Security review: `docs/INTERNAL-REVIEW.md`.

**Draft. Not deployed, not audited, not legally reviewed. No mainnet funds.**
Originally Phase 2 of the "Minty on Telegram" plan; the Telegram bot and signer that use these contracts live in a separate repository.

## Core property

Funds can't be stolen, and bad-trade damage is bounded:

- Money can only leave the vault to the user's withdrawal address (`withdraw()`), and anyone can trigger that.
- Minty's trading key can only call `trade()`, whose output must come back to the same vault, within caps.
- The LLM never touches keys or trades. Commands are plain code; the key lives in a separate signer service.

## What v0 enforces on-chain

Each vault UTXO is checked on its own against the output at the same index.

| Rule | How |
| --- | --- |
| Withdraw only to the user | `outputs[i].lockingBytecode == withdrawLockingBytecode`, same tokens, fee ≤ `maxWithdrawFee` |
| Trade proceeds stay in the vault | `outputs[i].lockingBytecode == inputs[i].lockingBytecode` |
| Per-trade BCH loss cap (price impact + fees) | `outputs[i].value >= inputs[i].value - maxTradeLossSats` |
| Allowlisted buys | BCH-only UTXO may receive a fungible token only with a depth-5 Merkle proof of `sha256(category)` against `allowlistRoot` (skipped when `allowAnyToken`) |
| Bounded sells | Token UTXO keeps its category and gives up ≤ `maxSellBps` of its amount; selling all of it needs `maxSellBps = 10000` |
| Rate limit | `this.age >= tradeCooldownBlocks`: each UTXO trades at most once per cooldown |
| No NFT trading | NFT UTXOs can only be withdrawn; buys can't receive an NFT (mutable/minting capability or a commitment) |

Tests: `test/mintyVault.test.ts` (23, MockNetworkProvider, `BCH_2026_05`).

## Differences from the plan

| Plan | v0 | Why |
| --- | --- | --- |
| Daily cap tracked in NFT state | Per-UTXO cooldown (`this.age`) | No state needed. Worst case is `maxTradeLossSats` per UTXO per cooldown. A daily cap needs a state NFT per vault (its own genesis), planned for v1 |
| Allowlist hash in an NFT commitment, updatable with delay | Root is a constructor arg, fixed per vault | Updating needs state + the maintainer decision. To change: withdraw, open a new vault |
| `changeAddress` with optional owner key | Address permanent | Matches the plan's "no owner key" default |
| Max price vs oracle / min output | Not on-chain. Minty's handler sets a min-output off-chain; the covenant only caps the BCH loss | Oracle vs min-output is an open decision |
| Fee cap | Covered by `maxTradeLossSats` (anything leaving the paired output, fees included) | |

## Known limits (honest list)

- **Token sells have no price floor.** A stolen trading key can sell up to `maxSellBps` of each token UTXO per cooldown for almost nothing. With 50% / 1 block, a token UTXO halves every block (~10 min). Lower `maxSellBps`, longer cooldowns, or an oracle-checked price fix this; that's the price-protection decision.
- **Griefing withdrawals.** Anyone can force a withdrawal. Funds still land with the user; the griefer can capture up to `maxWithdrawFee` sats per UTXO in their own output.
- **Fee burn.** Trading key can burn up to `maxTradeLossSats` per UTXO per cooldown as miner fee. Same cap.
- **Immutable NFT with an empty commitment** looks like plain FT to introspection. Don't deposit NFTs; withdraw still returns them.
- **Vault address = hash of all params.** The user must keep `vault.json` (or Minty must keep it for them) to rebuild the script. Minty should send it to the user at creation; nothing secret is in it.

## How it plugs into Telegram (not built yet)

1. `/start` (DM): ask for the withdrawal address, tier → build `VaultParams`, show the vault address, send `vault.json`.
2. `/deposit`, `/balance`: read UTXOs at the vault address.
3. `/buy`, `/sell`: Minty's handler quotes against Cauldron, computes a min-output, asks the user to confirm, then asks the signer to sign the vault inputs (`addVaultTradeInput`). Cauldron's pool input/output is added at its own index alongside.
4. `/withdraw`: `buildWithdraw` (no key needed).

The **signer** is its own service (own Railway project), holds the trading key from a secrets store, signs only vault inputs for transactions built by the command handlers, and alerts on unusual volume.

## Chipnet run (2026-11-14)

`scripts/chipnet-e2e.ts` + `scripts/rescue.ts`, throwaway keys in `.chipnet/` (gitignored). Stand-in pool = plain P2PKH, not Cauldron.

| Step | Result | Tx |
| --- | --- | --- |
| Setup: test token genesis, pool funded, 2 vault deposits | ok | `9029f41a92e563e437429eeceea1973a76ab4379ab490f148e13dfd27b5b9905` |
| Trade output outside the vault | rejected, `OP_EQUALVERIFY` | |
| BCH loss 50k over 20k cap | rejected, `OP_VERIFY` | |
| Wrong signing key | rejected, CHECKSIG | |
| Cooldown skipped (sequence 0) | rejected, locktime requirement | |
| Withdraw redirected to a stranger | rejected, `OP_EQUALVERIFY` | |
| Buy 1000 tokens for 10k sats (trading key) | accepted | `acb577d15a650ef339c630bd72a894b71d547b8f255e8ed05b506eb2d69a753c` |
| Sell 60% (cap 50%) | rejected, `OP_VERIFY` | |
| Sell 40% | accepted | `7ed9b64a0374a039384c1bede91efee46d4f34224a0f046e88f3bfbaeb642bf3` |
| Keyless rescue of both UTXOs to the user | accepted, vault empty, 831 sats fee per input | `2bb5fc1d7b9ab33d76a9a337d98eba6b4cdb8987d99263d896fde8908414e38b` |

Not covered: a real Cauldron pool, allowlist rejection on-chain (covered in the mock suite), griefing withdrawals.

## Open decisions that change this contract

- Price protection: oracle (which?) vs off-chain min-output only.
- Cap values per tier (`maxTradeLossSats`, `maxSellBps`, `tradeCooldownBlocks`, `maxWithdrawFee`). Current values in `src/vault.ts` `TIERS` are placeholders.
- Allowlist maintainer + delay (v1 state design), and how "top 10 / top 20" is defined.
- Owner key / `changeAddress`.
- One vault per user vs per tier.
- Trading fee and how it reaches the $MINTY revenue share (would be a fee output checked in `trade()`).
- DEX routing: Cauldron only, or more. The vault side doesn't care which DEX, as long as the DEX's own UTXOs pair at their own indices.

## Before mainnet

Cauldron integration test on chipnet, `/cashscript-contract-audit`-style review, external audit, legal review (bounded trading authority as "control"), low caps at launch.

## Chipnet faster blocks (found 2026-11-17)

Chipnet now runs ~1-minute blocks (avg 65 s over 24 blocks vs 376 s three days earlier; Faster Blocks, CHIP-2025-03). A legacy height-based relative lock of N now counts N 600-second chunks, so `tradeCooldownBlocks = 1` needs ~10 confirmations (still ~10 minutes of wall time). Reproduced with a plain P2PKH coin: `sequence = 1` rejected `non-BIP68-final` at 3-8 confirmations, accepted at 10. The covenant needs no change (`this.age` still compares the sequence value); off-chain coin selection uses `VAULT_CONFS_PER_LOCK_BLOCK=10` on chipnet, and a `non-BIP68-final` broadcast is treated as "still cooling down". First real vault <-> Cauldron trade through the signer: `dd74043837a52736bbe4df259aa5d124ba6789d9949060d5b4070be0a81ed3be` (200,000 sats -> 34,269 TEST).

## v1: 0-conf trading with an on-chain budget (2026-11-17)

v0's per-coin cooldown (`this.age`) made every coin wait ~10 minutes between trades. v1 replaces it with a rolling budget enforced on-chain, so trades chain at 0-conf.

- `contracts/MintyVaultV1.cash` (funds): no key, no cooldown. `trade()` only at input 0, and only when input 2 carries this vault's state NFT (`stateCategory` + mutable). Same per-coin rules as v0 (proceeds return, per-trade loss cap, allowlist, max sell %). `withdraw()` unchanged.
- `contracts/MintyVaultState.cash` (state): holds the vault's single mutable state NFT (minted once, no minting capability). Requires Minty's signature; accounts for exactly input 0 / output 0 of `fundLockingBytecode`; commitment `windowStart(4) | spent(8) | count(2)`; `spent <= maxLossPerWindowSats`, `count <= maxTradesPerWindow`; window clock = `tx.locktime` (unix time), pinned with `require(tx.time >= now)` so it can't run ahead of median time past.
- Layout: input/output 0 vault coin, 1 Cauldron pool, 2 state. Signer sets locktime = MTP - 1 (final only when strictly below MTP).
- Trust point at creation: the genesis tx must mint exactly one mutable NFT and no minting NFT (checked in tests; anyone can check it on-chain). A second state NFT would bypass the budget.
- Stolen key, worst case: `maxLossPerWindowSats` BCH and `maxTradesPerWindow` trades per vault per window (sells' token value is bounded by count x `maxSellBps`). Down from "per coin per 10 minutes", and trades are instant.

Tests: `test/v1.test.ts` (12, all three scripts in the BCH 2026 VM): genesis, chained buy-buy-sell, budget cap + lied commitment, trade-count cap, window reset, block-height locktime, wrong key, another vault's state NFT, extra coin riding along (refused at input 3), keyless withdraw.

Chipnet run (all at 0 confirmations, test vault with 300k-sat / 3-trade budget, trades via the signer):

| Step | Result |
| --- | --- |
| Genesis + deposit, unconfirmed | `031b338a…` / `57ff5d85…` |
| Buy 100k | `d53dc4d352bb800a3e162091d581e18630e303e079e8447b88fddbb7c3c3822e` (budget 101,628 / 1) |
| Buy 100k | `3655427b43f164d88b355c8eccae8bf0e87ffa023593c9799328cb6aa99151ef` (203,095 / 2) |
| Buy 100k | refused: 308,095 > 300,000 |
| Sell 25% | `333a26c9c5775695193287115a37fdbb1ad653c65f98a77817767ca30f3e6909` (203,095 / 3) |
| Buy 10k | refused: trade count |
| Same over-budget trade signed with the trading key, all software checks bypassed | **rejected by chipnet nodes** (`mandatory-script-verify-flag-failed`, state contract) |
| Keyless rescue via `scripts/rescue.ts` (v1-aware) | `f1c7d293a04d3de1937bd13201ba3fd852b19b87182021fdb13a91fcc1c58a46` |

## v1.1: change coin + merge (2026-11-17)

Problem found in use: a coin carries BCH plus at most one token (CashTokens rule) and a trading coin returns as itself (output 0), so in v1 a buy left all of the wallet's BCH inside the new token coin. The user's wallet then had no BCH-only UTXO and couldn't buy a second token ("no free BCH coin").

- `MintyVaultV11.cash` / `MintyVaultStateV11.cash`: optional output 3 = BCH-only coin back to the same wallet, counted as returned in both the per-trade cap and the state budget (budget only counts BCH that actually left). Buys keep a `TOKEN_COIN_SATS` (3,000) token coin and return the rest; sells return proceeds as a BCH-only coin; a full sell turns the coin BCH-only.
- `merge()`: keyless, exactly 2 BCH-only coins of the wallet -> 1 coin in the same wallet, fee <= maxWithdrawFee. The signer merges automatically when no single BCH coin covers a buy.
- A % sell covers every coin holding that token (one tx per coin, 0-conf chain).
- Withdraw fee is now charged to coins that can afford it (the covenant caps each coin's fee, not the split), so small token coins are withdrawn whole. Found when the first rescue of a v1.1 wallet refused a 1,000-sat token coin; token coins are now 3,000 sats so a token-only wallet can still pay its own withdrawal.
- `scripts/rescue.ts` recognizes `MintyVault v1.1` records (it didn't: second real bug caught by the chipnet run).
- Tests: `test/v11.test.ts` (13, VM): change coin, buy A then B at 0-conf, sell -> change, full sell, change sent elsewhere refused (input 0), token-carrying change not counted, merge ok / to thief / token coin / 3 coins / fee burn refused, withdraw with a small token coin, token-only wallet withdraw.
- Chipnet via the signer, all 0-conf: deposit 2 x 500k -> buy TEST 800k (auto-merge `cfdaeba3…`, buy `daacdde3…`) -> buy PUSDTEST 100k from the change (`ea7fedc5…`) -> sell 100% TEST (`b55a8c42…`) -> keyless rescue of all 3 coins incl. the token coin (`6aee5983…`). v1 wallets keep working unchanged.

## Aggregated routing: Cauldron + Guanaco (2026-11-17)

No contract change. Code: `src/pools.ts`, `src/router.ts`, `src/discovery.ts`; tests `test/pools.test.ts`, `test/router.test.ts`.

- **Guanaco pools** (guanaco.fi) are Cauldron-style constant-product pools paired by index, with fee tiers 0.01% to 1%. The current version also requires a protocol fee (fee/10, at least dust) paid to Guanaco's P2PKH at output `N-1-i` (pool at input `i`). The scripts were read off real mainnet pools: all 23 distinct pool scripts seen on mainnet are in `test/fixtures/guanaco-mainnet.json`. A wallet trade through each one runs in the VM, with tightness checks (one token more, or one protocol sat less, fails the pool's script).
- **Layout:** Guanaco pools sit at input/output 1 like Cauldron. The protocol-fee output and a zero-value `OP_RETURN` filler come after the wallet's outputs, so the fee lands at `N-2`. The protocol fee counts as BCH the trade spent (budget, per-trade cap).
- **VM check before every send:** `buildTrade` now runs every input script in the BCH 2026 VM and refuses to return a failing tx. A misread pool can only fail to trade.
- **Router:** for each order it tries the best single pool, then splits across up to 3 pools, allocated greedily in 40 slices to whichever pool gives the most for the next slice. Each extra leg is charged 1,500 sats, and a split must beat the best single pool by at least 0.3%. Results are within 0.1% of brute force in tests. A split executes as chained 0-conf wallet trades, one per pool, and each counts as a trade on the budget.
- **Discovery:** Cauldron's indexer misses pools. On mainnet it did not list the biggest Cauldron pools of a top token. So on mainnet, discovery also reads every unspent P2SH32 coin of the token from Chaingraph and recovers its script from the tx that created it (a pool trade reveals the redeem script). Never-traded pools are matched via their `SUMMON`/`GUANAC` creation tag against every known script for that owner. Discovery only points at pools: the coins are read from Electrum.
- **Mainnet, read-only** (`npx tsx scripts/route.ts <category>`):
  - Top Guanaco token: 64 pool coins (Cauldron 510 BCH, Guanaco 251 BCH). A 100 BCH buy gets +12.8% vs the deepest single pool; 10 BCH gets +1.5% via Cauldron + Guanaco 0.05%.
  - $MINTY: 16 Cauldron pool coins + 1 Guanaco. A 0.2 BCH buy gets +6%.
- **Chipnet:**
  - Own Guanaco-script pool (`scripts/chipnet-pool.ts guanaco <sats> <level>`).
  - Split buy 82% Cauldron / 17% Guanaco 0.05%: `5bd9a257…`, `ac42c6fe…` (Guanaco leg paid its 546-sat protocol fee).
  - A 2-coin sell after an outside trade hit the pool: `5224de45…`, `8475a7dc…`.

## v1.2: atomic multi-pool trades (2026-11-17)

One trade can fill across up to 3 pools (Cauldron and Guanaco mixed) in **one** transaction: every pool fills or none does. This replaces v1.1; there were no live wallets.

- **Layout:**
  ```
  inputs/outputs 0..k-1   pools (each pairs input i with output i)
  k                       wallet coin
  k+1                     state NFT
  output k+2              optional BCH-only change (= tx.inputs.length)
  outputs after that      Guanaco protocol-fee outputs
  ```
  Single-pool trades are `[pool, wallet, state, change]`: state and change keep their v1.1 positions.
- **Why pools come first:** Guanaco wants pool i's fee at output `N-1-i`, so with fee-taking pools at the lowest inputs their fee outputs fill the tail exactly. That means no filler outputs and no multiple-`OP_RETURN` standardness question. The oldest Guanaco scripts (fee at `N-1`) go first, at most one per trade.
- **Funds contract:** `trade()` runs at any input `w` and needs this wallet's state NFT at `w+1`. Value returned = output `w` + output `tx.inputs.length` (if it's a BCH-only coin of this wallet). The change index is always greater than `w`, so it is never double-counted. Only one state NFT exists, so only one wallet coin per tx can trade.
- **State contract:** the wallet coin is the previous input (`w = this - 1`), and output `w` must return to the wallet. The state continues at its own index. Loss is computed exactly like the funds contract. One multi-pool trade counts as one trade.
- **Builder:** `buildTrade({ legs: [{ pool, amount }…] })` sorts the pools, lays out the outputs, and VM-checks the whole tx.
- **Router:** an extra pool now costs ~300 sats of tx size (not a whole tx). It splits when that beats the best single pool by at least 0.1%.
- **Tests:**
  - `test/multipool.test.ts`:
    - 2-pool and 3-pool trades, with tightness per pool;
    - mixing an old 'last' Guanaco script with a current one;
    - atomicity (one bad leg invalidates all);
    - layout attacks: moved change, change to a thief, state not right after the wallet coin, forged commitment;
    - a MockNetworkProvider chain: routed buy, buy, sell each coin, then keyless withdraw, all built from the mock UTXO set.
  - The fuzz suite (`test/fuzz.test.ts`) now trades through 1 to 3 random pools (random Cauldron/Guanaco tiers and depths).
  - 77 tests in all.
- **Chipnet:**
  - v1.2 wallet genesis `0d549e33…`.
  - Atomic sell through Guanaco 0.05% + Cauldron in one tx: `73aca6c05a0141ef45bb6c3b00ad8b39d6428c327b956dc3279fe38ba0511e77`. Its layout: in = [Guanaco, Cauldron, wallet, state], out = [Guanaco, Cauldron, wallet, state, Guanaco fee].
- **Still not atomic:** a % sell when the wallet holds a token in several coins is one tx per coin, because only one wallet coin can trade per tx. Each of those txs is atomic across its pools. A routed buy always makes a single token coin.

## v1.3: withdraw an amount (2026-11-17)

- **`withdrawSome(sig)` on the funds contract** (trading key, like `merge`): output i pays part of the coin to the user's fixed withdrawal script, and output i+1 returns the rest to the wallet. Both outputs keep the coin's token category, the token amounts add up exactly, and the fee is capped. Funds can still only go to the user or back into the wallet. Keyless `withdraw()` (whole coins, the rescue path) is unchanged, but its ABI index moved to 3; the rescue file reads it from the ABI.
- **Builder:** `buildWithdrawAmount` sends whole coins first, then at most one split coin. Each coin pays at most `maxWithdrawFee` of the network fee, and the split coin pays first, so the user gets exactly the amount. BCH withdrawals use BCH-only coins; token withdrawals carry 800 sats with the tokens.
- **Fee cap raised from 2,000 to 4,000 sats per coin** (`DEFAULT_MAX_WITHDRAW_FEE`). The wallet script is now 919 bytes and travels with every coin spent, so a 2-coin merge is about 2,050 bytes and no longer fit the old cap. The cap only bounds the fee a withdrawal or merge can burn.
- **Known limit:** an immutable NFT with an empty commitment looks exactly like a fungible-only coin to introspection (no capability byte), so `withdraw`/`withdrawSome` cannot tell whether such an NFT is being dropped. The trading flow never buys NFTs; it only matters if a user deposits one.
- **Tests:** `test/withdraw-some.test.ts` (honest cases, refusals, and every diversion refused). 90 tests in all.
- **Chipnet (a test wallet, genesis `81fd4935…`):** withdraw exactly 0.01 tBCH (`aa4bb4cc…`), and withdraw 10% of TEST (`1cd3861a…`).

## 2026-11-20: up to 10 pools per trade

Question: is the 3-pool cap leaving money on the table? Ran our router read-only on live mainnet pools (Cauldron TVL feed `indexer.riften.net/cauldron/tvl`, then `discoverPoolScripts` + Electrum) for the 8 biggest tokens, comparing maxLegs 1/2/3/5/10 at 0.01-20 BCH, after the 300-sat leg cost. Results vs 3 legs (buy; sells are symmetric):

| token | pools (>=1 BCH) | BCH side | 0.1 BCH | 1 BCH | 5 BCH |
|---|---|---|---|---|---|
| 5e4a058f | 12 (4) | 816 | 0 | 0 | +0.05% |
| 2469acc5 | 58 (16) | 519 | 0 | +0.10% | +0.28% |
| 41b596d7 | 21 (9) | 416 | 0 | +0.03% | +0.17% |
| 7fa887fd | 13 (9 equal ~18 BCH) | 134 | +0.10% | +1.04% | +5.1% |
| 5932b2fd | 10 (1 dominant) | 97 | 0 | 0 | 0 |
| b38a33f7 | 47 (7) | 80 | 0 | +0.10% | +0.46% |
| d9ab24ed | 87 (11) | 41 | +0.27% | +2.9% | +12.7% |
| 963dbc7d | 31 (9) | 40 | +0.31% | +3.2% | +14.4% |

Most of the gain is reached by 5 legs; 10 still adds on the most fragmented tokens. Contracts have no pool limit (pools are inputs 0..w-1), so this is library-only: `MAX_POOLS_PER_TRADE = 10`. Measured tx sizes (buy): Cauldron 1/2/5/10 legs = 1,942/2,139/2,734/3,719 B; Guanaco 2,020/2,295/3,124/4,499 B, i.e. ~200-280 B per extra leg, so the router's 300-sat `legCost` is conservative and a 10-leg trade stays far under the 100 kB standard limit. Found on the way: the router could pick two oldest-Guanaco pools, which the builder refuses; fixed.

## v1.4 (2026-12-07): CashScript 0.14.0

A reviewer asked why the contracts were compiled with cashc 0.13.2 while the runtime used cashscript 0.12.1: two versions to reason about in a review. Moved both to 0.14.0, the latest. cashc 0.13.3 would have kept the old bytecode (tested), 0.14.0 does not (its optimizer changes MintyVault and MintyVaultState; `disableInlining` doesn't restore it). With one mainnet wallet live, moving now was the cheap moment. SDK 0.14 needed: input locking bytecode on every input, the unlocker's `generateLockingBytecode` removed, fee drafts via `getTransactionSize()`. Its stricter fee check exposed a real builder bug (trade fee sized on a draft without the change output), fixed with `settleFee`.

