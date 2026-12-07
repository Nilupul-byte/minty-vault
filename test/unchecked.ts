// Attack transactions in tests are built only to run them through the VM,
// never to broadcast. cashscript 0.14 refuses to build anything under
// 1 sat/byte, so these skip its fee and burn policy (the VM is the judge).
import { binToHex, encodeTransaction, type Transaction } from '@bitauth/libauth';
import type { TransactionBuilder } from 'cashscript';

export function unchecked(tb: TransactionBuilder): string {
  const tx = (tb as unknown as { buildLibauthTransaction(skipChecks: boolean): Transaction }).buildLibauthTransaction(true);
  return binToHex(encodeTransaction(tx));
}
