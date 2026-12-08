# Security policy

MintyVault is an **early release**: it runs on Bitcoin Cash mainnet behind @BCHMintyBot and has not had an external audit (an internal review is in `docs/INTERNAL-REVIEW.md`). Only deposit what you can afford to lose.

## Reporting a vulnerability

Please report security issues **privately**, not in a public issue:

- Use GitHub's private vulnerability reporting: the **Security** tab of this repository → **Report a vulnerability**.

Please include the contract or file, the spending path or function, what an attacker can do, and a reproduction (a failing test against `MockNetworkProvider` / the BCH VM is ideal; see `test/`). We'll acknowledge reports and credit reporters who want it.

## In scope

- `contracts/MintyVault.cash`, `contracts/MintyVaultState.cash`, `contracts/MintyOrder.cash` (v1.4) and their compiled artifacts.
- The transaction builders and helpers in `src/` (anything that could make a builder produce a transaction that loses user funds or breaks a guarantee in the README).
- The rescue tool (`src/rescue.ts`, `scripts/rescue.ts`): anything that could stop an owner from recovering funds.

Known limits and accepted risks are listed in the README ("Trust model and limits") and `docs/INTERNAL-REVIEW.md`; please check them first.
