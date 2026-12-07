# Security policy

MintyVault is a **draft**: it has not had an external audit and must not hold mainnet funds. It runs on the Bitcoin Cash **chipnet** test network only.

## Reporting a vulnerability

Please report security issues **privately**, not in a public issue:

- Use GitHub's private vulnerability reporting: the **Security** tab of this repository → **Report a vulnerability**.

Please include the contract or file, the spending path or function, what an attacker can do, and a reproduction (a failing test against `MockNetworkProvider` / the BCH VM is ideal; see `test/`). We'll acknowledge reports and credit reporters who want it.

## In scope

- `contracts/MintyVault.cash`, `contracts/MintyVaultState.cash` (v1.4), `contracts/MintyOrder.cash` and their compiled artifacts.
- The transaction builders and helpers in `src/` (anything that could make a builder produce a transaction that loses user funds or breaks a guarantee in the README).
- The rescue tool (`src/rescue.ts`, `scripts/rescue.ts`): anything that could stop an owner from recovering funds.

Known limits and accepted risks are listed in the README ("Trust model and limits") and `docs/INTERNAL-REVIEW.md`; please check them first.
