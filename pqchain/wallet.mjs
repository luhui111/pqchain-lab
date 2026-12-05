import { keygen, keyId, signBytes, V1, V2 } from './crypto.mjs';
import { ACTIVATE, signingBytes, signingPolicy } from './tx.mjs';

export function createWallet({ reserveNextKey = true } = {}) {
  return reserveNextKey ? { v1: keygen(V1), v2: keygen(V2) } : { v1: keygen(V1) };
}

export function receivingLock(wallet, height) {
  if (height >= ACTIVATE) {
    if (!wallet.v2) throw new Error('Receiving a V2 output requires a V2 public key');
    return { v: 2, id: keyId(V2, wallet.v2.publicKey) };
  }
  const lock = { v: 1, id: keyId(V1, wallet.v1.publicKey) };
  if (wallet.v2) lock.nextId = keyId(V2, wallet.v2.publicKey);
  return lock;
}

// Supply only the keys available to this signer. A retired V1 key is unnecessary.
export function signTransaction(unsigned, utxos, height, keys) {
  const available = new Map(keys.map(key => [keyId(key.alg, key.publicKey), key]));
  const tx = structuredClone(unsigned);
  tx.witnesses = tx.inputs.map((outpoint, i) => {
    const prev = utxos.get(outpoint);
    if (!prev) throw new Error(`Wallet cannot find input ${outpoint}`);
    const message = signingBytes(tx, i);
    return signingPolicy(prev.lock, height).map(([alg, id]) => {
      const key = available.get(id);
      if (!key || key.alg !== alg) throw new Error(`Missing wallet key for ${alg}`);
      return signBytes(key, message);
    });
  });
  return tx;
}
