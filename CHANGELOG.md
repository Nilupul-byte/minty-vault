# Changelog

All MintyVault versions. Only the latest is supported: during development, older versions are removed and their test wallets withdrawn. Every version was tested on **chipnet** (Bitcoin Cash testnet) first, and txids below are chipnet; v1.3 and later also run on mainnet behind @BCHMintyBot. Full working notes: [`docs/history/design-log.md`](docs/history/design-log.md).

## Tests: one attack per contract rule, plus mutation testing (2026-12-10, no contract or library change)

- **Gap found:** `npm run mutate` (new) deletes each `require()` in the contracts in turn and runs the suite. Before this change, 59 of 76 checks could be deleted with every test still passing, including the window budget, the trade count, and most `merge`, `withdrawSome` and `cancel` rules. The contracts were correct; the tests did not prove it. Most attack tests edited a transaction after it was signed, so the VM rejected the broken signature and never reached the rule under test.
- **`test/rules.test.ts`:** 63 tests, one per rule. Each pairs an honest transaction that must pass with an attack that breaks exactly that rule. The attack is built and signed from scratch with the trading key, which is what a thief holding that key could send, and it must fail at the input that owns the rule. 180 tests in total.
- **Result:** 71 of 76 checks are now caught. The other 5 are provably redundant and are listed with the reason in `scripts/mutate-allow.json`: the allowlist proof length is checked twice, the state input index, a fill's token amount, and `tx.time >= now` (cashc 0.14 already pins the locktime whenever a contract reads `tx.locktime`). CI runs the mutation test and fails on any new check that no test catches.

## v1.4: one CashScript version, 0.14.0 (library 1.5.0, 2026-12-07)

- **Compiler and SDK now match:** cashc **0.14.0** compiles the contracts (`pragma cashscript ^0.14.0`) and the cashscript **0.14.0** SDK builds the transactions. Before, contracts were compiled with cashc 0.13.2 while the runtime used the 0.12.1 SDK.
- **Same contract source, new bytecode.** cashc 0.14's optimizer compiles `MintyVault` and `MintyVaultState` to different (equivalent) bytecode, so **every wallet gets a new address**. v1.3 wallets must be withdrawn (keyless `withdraw()` keeps working on them) and recreated. `MintyOrder` compiles to identical bytecode (address unchanged). New fingerprints: MintyVault `07c5dc3e…c7dd`, MintyVaultState `4dcd5ae3…b00b`, MintyOrder `abd557be…8102` (`npm run verify`).
- Wallet records and rescue files are tagged `MintyVault v1.4`; a v1.3 record is refused instead of being read against the new bytecode.
- SDK 0.14 migration: every builder input carries its locking bytecode (`spendable()`), the Cauldron/Guanaco unlocker drops the removed `generateLockingBytecode`, and fee drafts are measured with `getTransactionSize()` (0.14 refuses to build a transaction under 1 sat/byte).
- **Fix (found by the stricter SDK):** a trade sized its miner fee on a draft built with a 5,000-sat fee. With that fee a sell's BCH change could fall under 3,000 sats and be left out, so the real transaction (with the change output) was ~44 bytes bigger than measured and paid ~0.97 sat/byte, which nodes refuse. `settleFee` now rebuilds until the fee covers the transaction it is in. Regression test added; fuzz property P1 covers it too.
- Tests: fixtures use chipnet addresses on the chipnet mock (0.14 checks the network prefix); attack transactions that are only run through the VM are built without the SDK's fee policy (`test/unchecked.ts`). 117 tests.

## Limit buys: Minty's fee charged at fill (library 1.4.1, 2026-11-22, no contract change)

- `buildFillOrder` takes `platformFee` on buy fills too: 1% of the BCH routed into the pools, paid as an extra output of the fill tx (as on take-profits). Minty no longer charges at placement, so a cancelled or refunded limit buy costs nothing. `MintyOrder.cash` is unchanged (its `fill()` checks only the wallet's output), so order addresses stay the same.
- Test: a buy fill with the fee passes the VM and returns the rest of the BCH to the wallet.

## MintyOrder v1: on-chain limit orders (2026-11-21, new contract; wallet contracts unchanged)

- New `contracts/MintyOrder.cash`: a limit buy or take-profit is one coin that anyone may fill only by paying the owner's wallet at least the order's price; Minty's key can cancel it back into the wallet; anyone can refund it to the owner's own address after `refundDelay` blocks (CSV, default 144).
- `src/order.ts`: `buildPlaceOrder` (a budgeted wallet trade into the order coin, `OP_RETURN "MNTO"` backup), `buildFillOrder` (through 1-10 pools, all proceeds to the wallet), `buildCancelOrder`, `buildRefundOrder`. Every tx is VM-checked.
- Tests: 17 VM tests incl. attacks (wrong payee, too few tokens, wrong token, shared payment across two orders, underpaid sell, wrong key, early refund). Chipnet run: `scripts/chipnet-orders.ts`.
- Review: `docs/INTERNAL-REVIEW.md` addendum (findings O1-O7).

## Rescue file: network-aware hint (library, 2026-11-20, no contract change)

- `buildRescueFile`: the "Option 1" rescue command now names the wallet's own network (`--network mainnet` or `chipnet`) instead of always `chipnet`.

## Routing: up to 10 pools per trade (library, 2026-11-20, no contract change)

- `MAX_POOLS_PER_TRADE = 10` (was 3) for the router default and the builder cap. Read-only study on live mainnet pools (8 biggest tokens by Cauldron liquidity): mid-cap tokens spread liquidity over many similar pools, and 10 legs beat 3 by ~0.3% at 0.1 BCH, ~1-3% at 1 BCH, ~5-14% at 5 BCH; tokens with 1-2 dominant pools gain ~0. Orders of 0.01 BCH never split.
- Router fix: never routes through two pools of the oldest Guanaco script (the builder refuses that layout; latent with 3 legs, likely with 10).
- Tests: a VM-valid 10-pool buy + sell (Cauldron, Guanaco tiers 0-5 and the oldest script), the 1..10 builder limit, fragmented-liquidity and oldest-Guanaco router cases.

## v1.3 (2026-11-17)

- **`withdrawSome(sig)`**: withdraw an exact amount of BCH or of a token; the rest stays in the wallet. Gated by the trading key so a stranger can't burn fees by splitting coins; funds still only go to the owner or back into the wallet.
- `buildWithdrawAmount`: whole coins first, then at most one split coin; each coin pays at most `maxWithdrawFee`.
- Default `maxWithdrawFee` raised from 2,000 to 4,000 sats per coin: the 919-byte wallet script travels with every coin spent, and a 2-coin merge alone exceeded 2,000.
- Keyless `withdraw()` unchanged (it moved to ABI index 3; the rescue file reads the index from the ABI).
- Chipnet: exact 0.01 tBCH withdrawal `aa4bb4cc7cc9f9426d7fbbcf4a17e3239161e58828ee9b0ea21a3b0a806e4780`; 10% of a token `1cd3861a57154df91488eea75f7d93e52b128f1001f3007af1678b0c3cec9ac6`.

## v1.2 (2026-11-17)

- **Atomic multi-pool trades**: 1-3 pools in one transaction, all fill or none do.
- New layout: pools first, wallet coin at any index `w`, state NFT at `w+1`, change at `tx.inputs.length`, Guanaco fee outputs at the tail.
- Builder support for an optional platform-fee output.
- Chipnet: one transaction selling through Guanaco 0.05% and Cauldron `73aca6c05a0141ef45bb6c3b00ad8b39d6428c327b956dc3279fe38ba0511e77`.

## Routing (library, 2026-11-17, no contract change)

- `src/pools.ts`: Cauldron V2 and every Guanaco script version (23 real mainnet scripts, VM-tested); `src/router.ts`: best single pool vs split; `src/discovery.ts`: indexer + chain-scan discovery (Cauldron's indexer was found to miss large pools).
- `buildTrade` runs every transaction through the BCH VM before returning it.

## v1.1 (2026-11-17)

- Optional **change output** (a BCH-only coin back to the wallet, counted as returned value), so a wallet can hold many tokens and still have free BCH.
- `merge` combines two BCH coins; made **trading-key-gated** after the internal review (finding #1: a keyless merge let anyone burn fees).
- `windowStart` widened to 5 bytes (no 2038 overflow); explicit `tokenAmount` pin on the state NFT output.
- Rescue: self-contained rescue file, on-chain parameter backup, `rescue --find`. Chipnet recovery drill (no rescue file, nothing signed), txid `02a5611e8bd8cc88f6064833735035b581f8101ad044661198a029e3a281ad2e`.

## v1 (2026-11-17)

- **0-conf trading with an on-chain budget**: a separate state contract holds one NFT with a rolling budget (BCH lost + trade count per window); the clock is the transaction locktime pinned by CLTV.
- Chipnet: an over-budget trade signed with the real trading key and broadcast directly, bypassing all software checks, was **rejected by the network**.

## v0 (2026-11-14)

- First draft: keyless `withdraw` to a fixed owner address, and `trade` gated by the trading key with a per-coin cooldown (`this.age`), per-trade loss cap, max sell %, and Merkle allowlist.
- Chipnet: six cap-breaking transactions rejected by nodes; a buy and a 40% sell accepted; keyless rescue emptied the wallet.
