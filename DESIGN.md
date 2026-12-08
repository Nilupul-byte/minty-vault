# MintyVault v1.4: design

This is the reference for the **current** contracts. How they got here is in [`CHANGELOG.md`](CHANGELOG.md) and the full working log in [`docs/history/design-log.md`](docs/history/design-log.md). Known risks are in [`docs/INTERNAL-REVIEW.md`](docs/INTERNAL-REVIEW.md).

**Status:** early release, live on mainnet (@BCHMintyBot), not externally audited. cashc 0.14.0 (contracts) and cashscript 0.14.0 (runtime): one CashScript version. BCH 2026 VM rules. v1.4 has the same contract source as v1.3; only the compiler changed (new bytecode, new addresses).

## Goal

A wallet that a chat bot can trade on the user's behalf, where the bot's key can never take the money:

- Funds can leave the wallet only to **(a)** the owner's fixed address, **(b)** back into the wallet, or **(c)** DEX pools in exchange for tokens, within limits written into the wallet's address.
- The owner can always get everything out **without any key and without Minty** (`withdraw()`).
- A stolen trading key can lose at most a bounded amount per time window.

## Two contracts per wallet

```
                      ┌──────────────────────────────────────┐
  user's coins ─────▶ │ MintyVault (funds)                   │  one P2SH32 address per wallet
                      │  trade · withdraw · withdrawSome ·   │
                      │  merge                               │
                      └──────────────────────────────────────┘
                      ┌──────────────────────────────────────┐
  1 mutable NFT ────▶ │ MintyVaultState (state)              │  holds the wallet's budget
                      │  trade (trading-key signature)       │
                      └──────────────────────────────────────┘
```

**Why two contracts.** Coins come and go, so the funds contract keeps no state. The budget lives in a single mutable NFT held by the state contract. The NFT is minted once at wallet creation with no minting capability, so a second one can never exist. Every trade must spend it, which means **only one wallet coin per transaction can trade**, and the budget can't be bypassed or double-spent.

### `MintyVault` (funds): parameters

Fixed when the wallet is created (they are part of its address):

| Parameter | Meaning |
|---|---|
| `withdrawLockingBytecode` | The owner's locking script. The only place funds can leave to. |
| `stateCategory` | Category of this wallet's state NFT (internal byte order). |
| `tradingKey` | Public key that gates `merge` and `withdrawSome`. Trades are gated by the state contract. |
| `allowlistRoot` | Merkle root over `sha256(category)`, depth 5 (up to 32 tokens). |
| `allowAnyToken` | 1 = any fungible token may be bought, 0 = allowlist only. |
| `maxTradeLossSats` | Max BCH one trade may move out of the wallet coin. |
| `maxSellBps` | Max share of a token coin one trade may sell (10000 = 100%). |
| `maxWithdrawFee` | Max network fee per coin for `withdraw`, `withdrawSome`, `merge` (default 4,000 sats). |

### `MintyVault` (funds): functions

| Function | Who | Rule |
|---|---|---|
| `trade(proof, leafIndex)` | anyone, but only with this wallet's state NFT at the next input (whose contract requires the trading key) | Output `w` returns to this wallet. Output `w` + the change output keep at least `input - maxTradeLossSats`. Buys: fungible tokens only, Merkle proof unless `allowAnyToken`. Sells: same category, at most `maxSellBps`. |
| `withdraw()` | **anyone, no signature** | The coin at input `i` goes whole to `withdrawLockingBytecode` at output `i`: same tokens, fee at most `maxWithdrawFee`. |
| `withdrawSome(sig)` | trading key | Output `i` pays part of the coin to the owner, output `i+1` returns the rest to the wallet. Same token category on both, token amounts add up exactly, fee at most `maxWithdrawFee`. Not for NFTs. |
| `merge(sig)` | trading key | Exactly 2 BCH-only coins of this wallet → 1 coin back in the wallet, fee at most `maxWithdrawFee`. |

### `MintyVaultState` (state)

Parameters: `fundLockingBytecode`, `tradingKey`, `maxLossPerWindowSats`, `maxTradesPerWindow`, `windowSeconds`.

NFT commitment (15 bytes): `windowStart` (5 bytes LE, unix time) · `spent` (8 bytes LE, sats) · `count` (2 bytes LE).

`trade(sig)`, at input `i`:
1. Signed by `tradingKey`.
2. Input `w = i - 1` is a coin of this wallet, and output `w` returns to it.
3. The NFT continues at output `i`: same script, category, value and token amount.
4. **Clock:** `now = tx.locktime` (must be a unix time) and `tx.time >= now`, so the network only accepts the transaction once median-time-past has reached `now`. A key holder can't claim a future time to unlock a fresh budget early. If `now >= windowStart + windowSeconds`, the window restarts at `now`.
5. **Loss** = input `w` value − output `w` value − (the change output, if it is a BCH-only coin of this wallet), floored at 0. `spent += loss`, `count += 1`; both must stay within their limits.
6. Output `i` carries exactly the new commitment.

There is no other function: the NFT can only ever move as a budgeted trade.

## Transaction layout

```
inputs                         outputs
0 .. k-1   DEX pools           0 .. k-1   pools (new reserves)        ← each pool pairs input i with output i
k          wallet coin         k          wallet coin (tokens or BCH)
k+1        state NFT           k+1        state NFT (budget updated)
                               k+2        optional change: BCH back to the wallet   (= tx.inputs.length)
                               …          optional platform fee output
                               …          Guanaco protocol-fee outputs (tail)
```

- **1 to 10 pools per trade (`MAX_POOLS_PER_TRADE`, a library limit; the contracts have none), all-or-nothing:** if any pool's own rule fails, the whole transaction is invalid.
- **Pools come first** because Guanaco requires the protocol fee for the pool at input `i` at output `N-1-i`, counted from the end. Fee-taking pools go first, so their fee outputs fill the tail exactly. The oldest Guanaco script wants its fee at `N-1` and must be the first pool (at most one per trade).
- **The change index is `tx.inputs.length`**, so both contracts find it without arguments, and it can never equal `w` (no double counting). An extra input shifts it, which makes the trading coin itself refuse the transaction.
- **A platform fee**, when present, sits after the change slot and before the Guanaco fee outputs. It counts as BCH lost (budget and per-trade cap).

## Coins inside a wallet

A coin can carry BCH plus at most one token category. A buy turns a BCH coin into a token coin holding 3,000 sats (so it can always pay its own withdrawal fee), and returns the rest of the BCH as a change coin. A sell returns proceeds as change. `merge` combines BCH coins when no single one is large enough.

## Pools

`src/pools.ts` models **Cauldron V2** and **every Guanaco pool script found on mainnet** (23 distinct scripts in `test/fixtures/guanaco-mainnet.json`, collected from the chain). They are constant-product pools:

```
(S' − lpFee) × T'  ≥  S × T
```

- **Cauldron:** 0.3% fee, all kept in the pool.
- **Guanaco:** fee tiers from 0.01% to 1%. Current scripts also require a tenth of the fee (at least 546 sats) to be paid to Guanaco at the output described above.

Quotes are exact integer searches against these inequalities. **Every transaction a builder returns has first passed the BCH 2026 VM** (`scriptCheck` in `src/wallet.ts`), so a misread pool can only fail to trade, never trade wrongly.

**Routing** (`src/router.ts`): compares the best single pool with greedy splits across 2-10 pools (`MAX_POOLS_PER_TRADE`). Each extra pool is charged ~300 sats of transaction size, and a split must beat the best single pool by 0.1%. At most one pool of the oldest Guanaco script per trade (its fee output must be the last one).

**Discovery** (`src/discovery.ts`): Cauldron's indexer, plus, on mainnet, every unspent P2SH32 coin of the token found via Chaingraph, with its script recovered from the transaction that created it. Discovery only points at pools; coins are always read from Electrum.

## On-chain limit orders (`MintyOrder`)

A third contract, one coin per order, bound to one wallet by its parameters: `walletLockingBytecode`, `ownerLockingBytecode` (the wallet's withdrawal script), `tradingKey`, `category`, `isBuy`, `minOut`, `minCoinSats`, `maxFee`, `refundDelay`.

| Function | Who | Rule (output `i` = this input's index) |
|---|---|---|
| `fill()` | anyone | Buy: the coin is BCH-only; output `i` pays the wallet ≥ `minOut` fungible tokens of `category` and ≥ `minCoinSats`. Sell: the coin holds `category`; output `i` pays the wallet ≥ `minOut` sats, BCH only. No NFT on the payment. |
| `cancel(sig)` | trading key | Output `i`: the same coin back into the wallet, fee ≤ `maxFee`. |
| `refund()` | anyone, no key | After `refundDelay` blocks (CSV): the same coin to the owner's own address, fee ≤ `maxFee`. |

**Placing** is an ordinary `MintyVault.trade()` (budgeted by the state NFT) whose value goes to the order coin: a buy takes BCH from a BCH coin (no fee here: Minty's 1% is charged at fill, so a cancelled or refunded order costs nothing); a take-profit moves tokens out of a token coin, with an operator input paying the miner fee and the order coin's 2,000 sats. The funding tx carries `OP_RETURN "MNTO" <side, category, minOut, minCoinSats, maxFee, refundDelay>`.

**Filling** (`buildFillOrder`): pools `0..k-1`, the order coin at `k`, output `k` pays the wallet; everything the pools return goes to the wallet. Minty's 1% is paid in the fill tx (an extra output after the wallet's): a buy pays 1% of the BCH routed into the pools (as a spot buy), a take-profit 1% of the proceeds. `fill()` only checks output `k`, so the fee needs no contract change; a third-party filler may leave it out. Whole fills only.

Limits: the wallet's allowlist is not checked on-chain for limit buys (the tokens arrive in the fill, not the funding trade): the signer enforces it. Stop-losses are not offered (an order selling below market would be taken at once).

## Recovery

- **Keyless `withdraw()`**, from the README's rescue section or `npm run rescue`.
- **Open orders**: `refund()` needs no key (after `refundDelay` blocks) and pays the owner's address; the order's parameters are in its funding tx (`MNTO`).
- **Rescue file** (`minty-rescue-1`): parameters, full redeem script and unlocking recipe. Verified before anything is sent.
- **On-chain parameter backup**: each wallet's creation transaction carries `OP_RETURN "MNTY" <version 0x13> <params>`, so `npm run rescue -- --find <owner address> --operator <operator address>` rebuilds every wallet of an owner from the chain alone.

## Constants (`src/`)

| Constant | Value |
|---|---|
| Max pools per trade | 3 |
| Token coin BCH | 3,000 sats |
| State NFT value | 1,000 sats |
| Default `maxWithdrawFee` | 4,000 sats per coin |
| Builder fee-rate ceiling | 5 sats/byte |
| Dust: BCH output / token output | 546 / 800 sats |
| Allowlist depth | 5 (32 tokens) |
| Wallet script size | 919 bytes |
