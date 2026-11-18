# minty-vault

> **Current version (2026-11-17): MintyVault v1.1 only** (`contracts/MintyVault.cash` + `contracts/MintyVaultState.cash`, code in `src/wallet.ts`). The v0 (per-coin cooldown) and v1 (no change coin) contracts and code were removed during development; the sections below about them are kept as history. Security review: `SECURITY-AUDIT.md`.

MintyVault: a per-user, non-custodial covenant vault on Bitcoin Cash, so Minty can trade CashTokens for a user from Telegram chat without being able to take their funds.

**Draft v0. Not deployed, not audited.** Design and limits: [DESIGN.md](DESIGN.md).

```
contracts/MintyVault.cash   the contract (cashc 0.13.2, pinned)
contracts/MintyVault.json   compiled artifact
src/vault.ts                params, tier presets, allowlist Merkle tree
src/transactions.ts         withdraw builder, trade input helper
scripts/rescue.ts           move all vault funds to the owner (no key needed)
test/                       MockNetworkProvider suite (BCH_2026_05)
```

```
npm install
npm run compile     # recompile the artifact
npm test
npm run typecheck
npm run rescue -- vault.json [--network chipnet] [--broadcast]
```
