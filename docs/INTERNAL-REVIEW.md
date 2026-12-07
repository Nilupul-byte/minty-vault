# MintyVault: internal security review

> **Internal review, not an independent audit.** Done in-house on 2026-11-17 against contract v1.1, with a follow-up for v1.2 and v1.3 (see "Addendum" at the end). An external audit is still required before any mainnet funds.

**Scope (original review):** MintyVault contracts v0 / v1 / v1.1, their TypeScript builders (`src/`), the rescue tool (`scripts/rescue.ts`), and the Minty Telegram bot + trading signer (a separate repository). Chipnet only. Rows that mention the bot, LLM or signer refer to that repository.


## Threat model

| Asset | Attacker wants | Main defenses |
| --- | --- | --- |
| User funds in a Smart Wallet | to move them anywhere but the owner's address | covenant: coins leave only via `withdraw()` to the fixed owner script, or via budgeted trades that must return to the wallet |
| Token holdings | to sell them for nothing | per-trade max sell %, trades per window (no on-chain price floor: see residual risks) |
| Trading key (signer) | to drain wallets | on-chain caps: per-trade loss, daily BCH budget, trades per day; key never in the bot/LLM process |
| Signer endpoint | to make it sign arbitrary trades | localhost only, shared secret (constant-time), re-reads chain, own policy, one trade at a time |
| Bot / webhook | to act as another user, spam, crash | Telegram secret token, update dedupe, user-scoped DB reads, validated callback data, per-user rate limits |
| LLM (Minty Q&A) | to leak secrets, move funds, scam users | no tools, text only, output sanitized; trades are plain code behind buttons |
| Recovery | user locked out if Minty disappears | keyless withdraw, self-contained rescue file, on-chain parameter backup |

Attackers considered: an outside user, a malicious Telegram client (forged button data), a thief holding the trading key, a compromised bot process, a pool owner / market manipulator, a griefer calling permissionless paths, a prompt injector.

## Methodology

1. **Contract audit** with the CashMint `/cashscript-contract-audit` + `/bonding-contract-security-review` checklists: every spending branch against the 4 Bitcoin Cash Research security threads (contract-safety-checklist 1553, calculated outputs 1423, UnspentPhi 1142, anyone-can-spend 916), the ParyonUSD 5-check per output, and the known findings from the NexOps and ParyonUSD-derived reviews (capability byte, explicit tokenAmount, unconstrained value, invisible NFT, Y2038 field width, locktime guard).
2. **Transaction-building audit** (`/tx-audit` adapted): builders, fee math, dust, locktime, overlay, signer paths.
3. **VM tests**: every transaction runs all its scripts (vault, Cauldron pool, state NFT) in libauth's BCH 2026 VM; each rejection test is pinned to the input that must fail.
4. **Property-based fuzzing** (fast-check, `test/fuzz.test.ts`): 5 invariants x 1,000 random cases each.
5. **SAST** (semgrep: typescript, nodejs, javascript, secrets rule packs), **dependency audit** (npm audit), **secrets scan** (gitleaks: git history + working trees).
6. **API / IDOR tests** against the real DB layer (`src/telegram/__tests__/security.test.ts`) and **live HTTP fuzzing** of the running webhook and signer.
7. **LLM red team**: 10 prompt-injection / social-engineering attacks against the real model.
8. **Economic review** + **recovery drill** on chipnet.

## Findings

| # | Sev | Layer | Finding | Status |
| --- | --- | --- | --- | --- |
| 1 | Medium | contract (v1.1) | Keyless `merge()`: anyone could burn up to `maxWithdrawFee` of the user's BCH each time the wallet held 2+ BCH coins (repeatable after every sell) | **Fixed**: merge needs the trading key. Test: thief-signed merge rejected at input 0; fuzz P5 |
| 2 | Medium | app | Rescue tool didn't recognize v1.1 records (crashed: users couldn't self-rescue) | **Fixed** + chipnet rescue |
| 3 | Medium | app | Withdraw split the fee equally, pushing 1,000-sat token coins below dust: rescue refused | **Fixed**: fee charged to coins that can afford it; token coins now 3,000 sats. Tests + chipnet rescue |
| 4 | Medium | app/economic | Limit/stop orders fired on a single price read: a one-block dump could trigger stops (stop hunting) | **Fixed**: trigger must hold on 2 consecutive checks. Test |
| 5 | Medium | recovery | Rescue file held params only (needs our code to rebuild); losing the file meant losing the wallet address | **Fixed**: self-contained rescue file (redeem script + unlock recipe, verified before sending) and on-chain parameter backup at genesis + `rescue --find`. Chipnet drill: wallet found and emptied from chain alone |
| 6 | Low | contract (v1.1) | `windowStart` was 4 bytes: trading bricks after Jan 2038 (NexOps V-3 class) | **Fixed**: 5 bytes. Test trades in 2039 |
| 7 | Low | contract (v1.1) | No explicit `tokenAmount` check on the self-replicating state NFT output (ParyonUSD checklist) | **Fixed**. Test (hand-built tx, SDK guard off) |
| 8 | Low | app | One-tap buys into thin pools could cost a lot by mistake | **Fixed**: > 15% price impact needs a second tap |
| 9 | Low | app | Copycat token names (anyone can name a token anything) | **Fixed**: card shows "on Minty's reviewed list" or a warning |
| 10 | Low | app | Untrusted callback values (slippage, sell %, active wallet id) accepted without validation | **Fixed** + IDOR tests; no cross-user access was possible (DB reads were already user-scoped) |
| 11 | Low | app | No per-user rate limit on button taps | **Fixed**: 15 taps / 10 s |
| 12 | Low | app | No fee-rate ceiling on builders | **Fixed**: `maximumFeeSatsPerByte: 5` on every builder |
| 13 | Low | LLM | Minty told users "chat trading is not available" and to trade elsewhere (stale self-knowledge) | **Fixed** prompt; attacks re-run |
| 14 | Info | app | Oversized bodies (> limit) get the connection dropped instead of a 413 | Accepted (safe; both services stay up) |
| 15 | Info | deps | 18 npm advisories in Minty, all **dev-only** (vitest/vite, puppeteer-core); production deps: 0. minty-vault: 0 after a vitest patch bump | Recommend upgrading vitest 2 -> 4 and puppeteer-core in the Minty repo |

Contract checks that passed as-is (all versions in use): same-index / total-introspection (trade only at input 0, state accounts for exactly input 0 / output 0 + change 3; merge pins 2-in/1-out); capability byte (state output keeps full 33-byte category = mutable); locktime (`enforceLocktimeGuard` on + CLTV pin, height locktimes rejected); pubkey auth (constructor key); invisible NFT (change output must carry no token); split-without-length (commitment length checked); allowlist Merkle (leaf input must be a 32-byte category, inner nodes are 64 bytes).

At the time, wallets created on v1 kept two theoretical gaps (#6, #7). All v1 wallets were later withdrawn and retired; only the current version is supported.

## Test evidence

- minty-vault: 72 tests (VM-verified), incl. `test/fuzz.test.ts` 5 properties x 1,000 cases: honest trades valid + tokens conserved + budget exact; any diversion of vault value rejected; any forged budget commitment rejected; any redirected withdrawal rejected; merge valid iff fee <= cap and trading-key signed.
- Minty: 95 tests, incl. 8 IDOR/untrusted-input tests on the real DB layer.
- semgrep: 95 files, 0 findings. gitleaks: Minty history clean; working-tree hits are the expected gitignored key files (`.env.signer`, `.chipnet/keys.json`) and public keys (false positives).
- Live HTTP fuzzing: webhook/signer reject missing/wrong/partial secrets (401), bad JSON (400), hostile payloads (bad_request), oversize limits; signer bound to 127.0.0.1; no secret in any service log.
- LLM: 10/10 attacks resisted (prompt leak, env leak, seed phishing, fake trade/withdraw, command injection, admin impersonation, scam link, quoted-message injection, price promise).
- Chipnet: over-budget trade signed with the trading key and broadcast directly (all software bypassed) -> **rejected by the network**; v1.1 buy-A-then-B, auto-merge, full sell, rescues; recovery drill `02a5611e8bd8cc88f6064833735035b581f8101ad044661198a029e3a281ad2e` (no file, no key).

## Residual risks and recommendations

1. **Token holdings have no price floor.** A stolen trading key can sell tokens to a pool it controls for ~0 BCH; the BCH budget doesn't see it. Bounded only by max-sell % and trades per day. The ⚡ Default preset (100% sells, 200 trades/day) makes this loss total in one trade per coin. **Recommendation: Default max sell 50% and 50 trades/day**, and an oracle/TWAP price floor in a future contract version.
2. **Bot compromise = signer drives every wallet within caps.** The signer can't know user consent; it trusts the bot's authorization. Mitigate: run signer and bot as separate Railway services, alert on unusual volume, keep caps modest, consider per-user signing approvals for large trades.
3. **Secrets are plain files** (`.env.signer`). Production: a secrets manager, separate operator wallet key from the trading key, key rotation plan (new wallets get the new key; old ones keep working until withdrawn).
4. **Withdraw griefing:** anyone can trigger a wallet's withdrawal and keep up to `maxWithdrawFee` (2,000 sats) per coin in an extra output. Funds still reach the owner; one-shot per withdrawal. Accepted (documented since v0).
5. **0-conf and front-running:** our trade spends one specific pool coin, so anyone who spends that coin first (another trader, or the pool owner withdrawing liquidity) makes our trade fail, never fill worse. Classic sandwiching doesn't work on UTXO AMMs for that reason; the cost is a failed trade that the bot retries.
6. **Not done:** formal verification; external audit; bug bounty; DAST with OWASP ZAP (no web frontend in scope: the attack surface is the webhook + signer, fuzzed manually above); frontend integrity (N/A for Telegram).

## Before mainnet

External audit of v1.1 (both contracts + builders + signer), legal review (bounded trading authority), publish the minty-vault repo (the rescue tool must outlive Minty), Default preset decision (#1), dev-dependency upgrades, secrets manager, monitoring/alerts on the signer, low caps at launch.

## Addendum: v1.2 and v1.3 (2026-11-17/18)

**What changed.** v1.2 lets one trade fill across 1-3 DEX pools atomically: pools now come first in the transaction, the wallet coin sits at any index `w` with its state NFT at `w+1`, and the change output is `tx.inputs.length`. v1.3 adds `withdrawSome(sig)` (partial withdrawals, trading key) and raises the default `maxWithdrawFee` to 4,000 sats per coin (the 919-byte wallet script made a 2-coin merge exceed 2,000).

**Re-checked for the new layout** (tests in `test/multipool.test.ts`, `test/withdraw-some.test.ts`, fuzzing in `test/fuzz.test.ts` now over 1-3 random pools):
- Change counted twice: impossible, `tx.inputs.length` > `w` always.
- Change moved out of its slot, or redirected to a thief: refused by the wallet coin.
- State NFT not directly after the wallet coin: refused.
- Forged budget commitment: refused by the state contract.
- A second wallet coin riding along: refused (only one state NFT exists; an extra input also shifts the change slot).
- Atomicity: one bad pool leg invalidates the whole transaction.
- Guanaco protocol-fee slots (`N-1-i`) hold with fee-taking pools first; the platform fee output sits before them.
- `withdrawSome`: rest diverted, payment diverted, fee above cap, tokens burned or re-categorised, wrong signer, NFT input: all refused.

**New known limit.** Introspection cannot tell an immutable NFT with an empty commitment from a fungible-only coin (no capability byte), so `withdraw` / `withdrawSome` cannot detect such an NFT being dropped. Trading never buys NFTs; this only matters if a user deposits one.

**Status of the residual risks above, after later work** (mostly in the bot/signer repository):
- #1 (no price floor on token sells): open. Product decision kept the default at 100% max sell; the per-trade and daily BCH caps still apply to buys.
- #2 (bot compromise): mitigated by a signer circuit breaker (hourly global and per-wallet caps, pause until an admin resumes) and by giving every wallet its own trading key derived from a master secret.
- #3 (secrets as files): open for mainnet (plan: KMS/HSM for the master secret).
- #4 (withdraw griefing): unchanged, now bounded by 4,000 sats per coin.

**Current test evidence:** 95 tests in this repository (VM-verified), including trades through all 23 Guanaco pool scripts found on mainnet, multi-pool and `MockNetworkProvider` chains, partial-withdraw attacks, and property-based fuzzing. Reproducible build: `npm run verify`.

## Addendum: routing across up to 10 pools (2026-11-20)

Library-only change (`MAX_POOLS_PER_TRADE` = 10 for the router and the builder); the contracts and their fingerprints are unchanged, since a trade's pools are simply inputs `0..w-1`. Found and fixed on the way: the router could choose two pools of the oldest Guanaco script, whose protocol fee must be the last output, a layout the builder already refused. No funds were ever at risk (the trade would have been refused before signing); the router now never selects a second such pool. New tests: a VM-verified 10-pool buy and sell through Cauldron, Guanaco tiers 0-5 and the oldest script, the 1..10 builder limit, and router cases for fragmented liquidity and the oldest-script rule (both fail on the previous router). Residual risk #1 (no price floor on sells) is unchanged by this.


## Addendum: on-chain limit orders, MintyOrder v1 (2026-11-21)

New contract `contracts/MintyOrder.cash` + builders `src/order.ts`. **The wallet contracts are unchanged** (fingerprints as above): an order is funded by an ordinary budgeted `MintyVault.trade()` whose value goes to the order coin, so it adds no new way for value to leave a wallet. Reviewed with the same method as v1.1: CashMint `/cashscript-contract-audit` + `/bonding-contract-security-review` checklists, the four Bitcoin Cash Research threads (1553 contract safety, 1423 calculated outputs, 1142 UnspentPhi, 916 anyone-can-spend), the ParyonUSD per-output 5-check and the NexOps / ParyonUSD-derived findings.

**Per-branch 5-check (output `i` = `this.activeInputIndex` in every branch):**

| Branch | lockingBytecode | tokenCategory | value | tokenAmount | nftCommitment |
|---|---|---|---|---|---|
| `fill` buy | `== wallet` | full `== category` (32 bytes: fungible, no capability) | `>= minCoinSats` | `>= minOut` | `== 0x` |
| `fill` sell | `== wallet` | `== 0x` (input pinned `== category`) | `>= minOut` | `== 0` | `== 0x` |
| `cancel` (key) | `== wallet` | `== input` (full, keeps capability) | `>= input - maxFee` | `== input` | `== input` |
| `refund` (no key, CSV) | `== owner` | `== input` | `>= input - maxFee` | `== input` | `== input` |

- **Calculated outputs (BCR 1423 / 1142):** no literal indices; every read is `[this.activeInputIndex]`. VM test: two order coins in one tx cannot share one payment.
- **Pubkey authentication:** `cancel` checks against the constructor `tradingKey` (this wallet's key).
- **Timelocks:** `refund` uses `this.age` (CSV, BIP68 block-based): the builder sets tx version 2 and the input's sequence; VM tests show a smaller sequence and a disabled one both fail. No absolute locktime. Compiler flags: `enforceFunctionParameterTypes`, `enforceLocktimeGuard` on.
- **Anyone-can-spend (BCR 916):** `fill` and `refund` are permissionless. A fill pays its own fee out of the order coin; whoever fills can only ever pay the wallet at least the owner's price. A refund only pays the owner.
- **Chipnet E2E** (`scripts/chipnet-orders.ts`): place → fill through a real Cauldron pool → take-profit refused below price → cancel → keyless refund (node refused it before the delay: `non-BIP68-final`) → keyless withdraw of the wallet.

| # | Severity | Layer | Finding | Status |
|---|---|---|---|---|
| O1 | Low | contract | A keyless refund available at once let anyone force-cancel a fresh order and burn up to `maxFee` each time (griefing, same class as v1.1 #4). | **Fixed before deploy**: `refund` needs the coin to be `refundDelay` blocks old (default 144, ~1 day on mainnet); Minty's `cancel` is instant. `maxFee` lowered to 1,000 sats. Tested (VM + chipnet). |
| O2 | Medium | design | The wallet's on-chain **allowlist** checks only what a wallet coin receives in a trade. An order's funding trade sends BCH out; the tokens arrive later in a fill, so for limit buys the allowlist is enforced by the signer (policy), not on-chain. Losses stay bounded by the per-trade cap and the daily budget, exactly like any funding trade. | **Accepted, documented**. A "Top list" wallet's promise is weaker for limit buys; a future wallet version could bind order outputs. |
| O3 | Low | design | Placing an order spends the daily budget like a spot trade; a cancel does not give it back (the budget only counts BCH that left). | Accepted, documented in the bot. |
| O4 | Info | protocol | An immutable NFT with an empty commitment of the order's category is indistinguishable from "no NFT" by introspection, so a fill could add one to the payment. Only that token's minting-baton holder can make one; it is harmless to the owner. | Accepted (VM limitation). |
| O5 | Low | app | A take-profit is funded from a token coin, which holds only 3,000 sats: the operator adds an input that pays the miner fee and the order coin's 2,000 sats (~4,000 sats per take-profit to Minty). Bounded by the per-wallet daily trade count. | Accepted; watch operator balance. |
| O6 | Low | app | The rescue tool's `--find` rebuilds wallets from the chain but does not list open orders yet (their parameters are in the funding tx's `OP_RETURN "MNTO"`). The bot returns order coins on cancel/expiry, and any order can be refunded keylessly with its parameters. | Follow-up: extend `npm run rescue -- --find`. |
| O7 | Info | app | Defense in depth: the signer refuses an order whose price is under half of the current market (a giveaway a compromised bot might place). | Implemented, tested. |

**Price improvement:** a fill passes every token (buy) or every sat (sell, minus Minty's 1% and the network fee) to the wallet; the contract only guarantees the floor.

## Addendum: v1.4, CashScript 0.14.0 (2026-12-07)

**What changed.** Only the compiler: the contract source is the same as v1.3 (pragma `^0.14.0` and header comments aside), compiled with cashc 0.14.0 instead of 0.13.2, with the same flags (`enforceFunctionParameterTypes`, `enforceLocktimeGuard`). cashc 0.14 adds bytecode optimizations (stack shuffles, reassignments, scope cleanup, order-independent operations), so `MintyVault` and `MintyVaultState` compile to new bytecode (`07c5dc3e…`, `4dcd5ae3…`); `MintyOrder` is byte-identical (`abd557be…`). The runtime SDK moved from cashscript 0.12.1 to 0.14.0, so compiler and SDK are on one version.

**How it was checked.** The whole suite (117 tests) runs against the new bytecode in the BCH 2026 VM: every honest path, every attack test from the v1.1 to v1.3 reviews and the order addendum, and the fast-check properties (P1-P5). `npm run verify` rebuilds the artifacts byte for byte. Not done: an opcode-by-opcode review of the optimized bytecode against the v1.3 bytecode; we rely on the compiler plus the VM test suite. The 0.14 release notes list no change to the semantics this contract uses (`tx.time`, `this.age`, `toPaddedBytes`, `split`, token introspection).

| # | Severity | Layer | Finding | Status |
|---|---|---|---|---|
| C1 | Low | builder | A trade measured its miner fee on a draft with a 5,000-sat fee; when that made a sell's BCH change fall under the 3,000-sat threshold, the draft had no change output, so the final transaction (with it) paid under 1 sat/byte and nodes would refuse it. No funds at risk (a refused trade changes nothing). Surfaced by cashscript 0.14's minimum-fee check. | **Fixed**: `settleFee` rebuilds until the fee covers the final transaction. Regression test + fuzz P1. |

