import assert from 'node:assert/strict';
import test from 'node:test';
import { V1, V2, keygen, keyId, signBytes } from './crypto.mjs';
import { buildGenesis, Chain, genesisOutpoint } from './ledger.mjs';
import { ACTIVATE, RETIRE, makeTx, signingBytes, txid } from './tx.mjs';

function identity() {
  const oldKey = keygen(V1);
  const nextKey = keygen(V2);
  const id = keyId(V1, oldKey.publicKey);
  const nextId = keyId(V2, nextKey.publicKey);
  return { oldKey, nextKey, oldLock: { v: 1, id, nextId }, nextLock: { v: 2, id: nextId } };
}

const alice = identity();
const bob = identity();
const output = (amount, lock) => ({ amount, lock });
const genesis = buildGenesis([output(700, alice.oldLock), output(300, alice.oldLock)]);
const first = genesisOutpoint(genesis, 0);
const second = genesisOutpoint(genesis, 1);

function beforeHeight(height, initialBlock = genesis) {
  const chain = new Chain(initialBlock);
  while (chain.height + 1 < height) chain.mine([]);
  return chain;
}

function signed(inputs, outputs, signingKeys) {
  const tx = makeTx(inputs, outputs);
  tx.witnesses = signingKeys.map((keys, i) => {
    const message = signingBytes(tx, i);
    return keys.map(key => signBytes(key, message));
  });
  return tx;
}

function legacyPayment() {
  return signed([first], [output(250, bob.oldLock), output(450, alice.oldLock)], [[alice.oldKey]]);
}

test('ordinary payment creates recipient and change outputs; a confirmed input cannot be spent again', () => {
  const chain = beforeHeight(1);
  const pay = legacyPayment();
  chain.mine([pay]);
  assert.equal(chain.utxos.has(first), false);
  assert.deepEqual(chain.utxos.get(txid(pay) + ':0'), output(250, bob.oldLock));
  assert.deepEqual(chain.utxos.get(txid(pay) + ':1'), output(450, alice.oldLock));
  const secondSpend = signed([first], [output(700, bob.oldLock)], [[alice.oldKey]]);
  assert.throws(() => chain.mine([secondSpend]));
  assert.equal(chain.height, 1);
});

test('wrong owner, same-total tampering, duplicate inputs and inflation are rejected', () => {
  const chain = beforeHeight(1);
  const badOwner = signed([first], [output(700, bob.oldLock)], [[bob.oldKey]]);
  const changedAmount = legacyPayment();
  changedAmount.outputs[0].amount++;
  changedAmount.outputs[1].amount--;
  const repeated = signed([first, first], [output(1400, bob.oldLock)], [[alice.oldKey], [alice.oldKey]]);
  const inflation = signed([first], [output(701, bob.oldLock)], [[alice.oldKey]]);
  for (const tx of [badOwner, changedAmount, repeated, inflation]) {
    assert.throws(() => chain.mine([tx]));
    assert.equal(chain.height, 0);
  }
});

test('each witness binds its input index, even when both inputs share the same owner', () => {
  const chain = beforeHeight(1);
  const pay = signed([first, second], [output(1000, bob.oldLock)], [[alice.oldKey], [alice.oldKey]]);
  const swapped = structuredClone(pay);
  swapped.witnesses.reverse();
  assert.throws(() => chain.mine([swapped]));
  chain.mine([pay]);
  assert.deepEqual([...chain.utxos.values()], [output(1000, bob.oldLock)]);
});

test('a block with a second conflicting spend commits none of its transactions', () => {
  const chain = beforeHeight(1);
  const initial = chain.utxos;
  const pay = legacyPayment();
  const conflict = signed([first], [output(700, alice.oldLock)], [[alice.oldKey]]);
  assert.throws(() => chain.mine([pay, conflict]));
  assert.deepEqual(chain.utxos, initial);
  assert.equal(chain.tip.hash, genesis.hash);
  chain.mine([pay]);
  assert.equal(chain.height, 1);
});

test('height immediately before activation disallows the new output type and premature recovery', () => {
  const chain = beforeHeight(ACTIVATE - 1);
  const prematureOutput = signed([first], [output(700, bob.nextLock)], [[alice.oldKey]]);
  const prematureRecovery = signed([first], [output(700, bob.oldLock)], [[alice.nextKey]]);
  assert.throws(() => chain.mine([prematureOutput]));
  assert.throws(() => chain.mine([prematureRecovery]));
  chain.mine([legacyPayment()]);
  assert.equal(chain.height, ACTIVATE - 1);
});

test('first and last transition blocks enforce both signatures for precommitted coins and issue v2 outputs', () => {
  for (const height of [ACTIVATE, RETIRE - 1]) {
    const chain = beforeHeight(height);
    const migration = signed([first], [output(700, bob.nextLock)], [[alice.oldKey, alice.nextKey]]);
    for (const missing of [0, 1]) {
      const incomplete = structuredClone(migration);
      incomplete.witnesses[0].splice(missing, 1);
      assert.throws(() => chain.mine([incomplete]));
    }
    const outdatedOutput = signed([first], [output(700, bob.oldLock)], [[alice.oldKey, alice.nextKey]]);
    assert.throws(() => chain.mine([outdatedOutput]));
    chain.mine([migration]);
    assert.deepEqual(chain.utxos.get(txid(migration) + ':0'), output(700, bob.nextLock));
  }
});

test('upgraded output spends with the new owner key during the transition', () => {
  const chain = beforeHeight(ACTIVATE);
  const migrated = signed([first], [output(700, bob.nextLock)], [[alice.oldKey, alice.nextKey]]);
  chain.mine([migrated]);
  const input = txid(migrated) + ':0';
  const wrong = signed([input], [output(700, alice.nextLock)], [[alice.nextKey]]);
  assert.throws(() => chain.mine([wrong]));
  const pay = signed([input], [output(700, alice.nextLock)], [[bob.nextKey]]);
  chain.mine([pay]);
  assert.deepEqual(chain.utxos.get(txid(pay) + ':0'), output(700, alice.nextLock));
});

test('dormant coin after retirement requires the exact new key committed at receipt', () => {
  const chain = beforeHeight(RETIRE);
  const destination = [output(700, bob.nextLock)];
  for (const unauthorized of [alice.oldKey, bob.nextKey]) {
    assert.throws(() => chain.mine([signed([first], destination, [[unauthorized]])]));
  }
  const recovery = signed([first], destination, [[alice.nextKey]]);
  chain.mine([recovery]);
  assert.equal(chain.height, RETIRE);
  assert.deepEqual(chain.utxos.get(txid(recovery) + ':0'), output(700, bob.nextLock));
  assert.equal(chain.utxos.has(first), false);
});

test('uncommitted v1 can migrate at either transition boundary to a key generated after genesis', () => {
  const uncommitted = { v: 1, id: alice.oldLock.id };
  const initial = buildGenesis([output(1000, uncommitted)]);
  const ref = genesisOutpoint(initial, 0);
  for (const height of [ACTIVATE, RETIRE - 1]) {
    const chain = beforeHeight(height, initial);
    const fresh = keygen(V2);
    const lock = { v: 2, id: keyId(V2, fresh.publicKey) };
    const destination = [output(1000, lock)];
    const wrongOwner = signed([ref], destination, [[bob.oldKey]]);
    assert.throws(() => chain.mine([wrongOwner]));
    const migration = signed([ref], destination, [[alice.oldKey]]);
    chain.mine([migration]);
    const migrated = txid(migration) + ':0';
    assert.deepEqual(chain.utxos.get(migrated), destination[0]);
    const next = signed([migrated], [output(1000, bob.nextLock)], [[fresh]]);
    chain.mine([next]);
    assert.deepEqual([...chain.utxos.values()], [output(1000, bob.nextLock)]);
  }
});

test('an uncommitted v1 coin left until retirement stays frozen, even without any witness', () => {
  const uncommitted = { v: 1, id: alice.oldLock.id };
  const initial = buildGenesis([output(1000, uncommitted)]);
  const chain = beforeHeight(RETIRE, initial);
  const ref = genesisOutpoint(initial, 0);
  const destination = [output(1000, alice.nextLock)];
  const lateClaims = [[], [alice.oldKey], [alice.nextKey], [alice.oldKey, alice.nextKey]];
  for (const keys of lateClaims) {
    assert.throws(() => chain.mine([signed([ref], destination, [keys])]));
    assert.equal(chain.height, RETIRE - 1);
  }
  chain.mine([]);
  assert.deepEqual(chain.utxos.get(ref), output(1000, uncommitted));
});

test('v1 permits an omitted recovery id, but rejects null recovery ids and extra fields', () => {
  const chain = beforeHeight(1);
  const uncommitted = { v: 1, id: bob.oldLock.id };
  for (const invalid of [{ ...uncommitted, nextId: null }, { ...uncommitted, extra: 1 }]) {
    assert.throws(() => buildGenesis([output(1000, invalid)]));
    const malformed = signed([first], [output(700, invalid)], [[alice.oldKey]]);
    assert.throws(() => chain.mine([malformed]));
  }
  const pay = signed([first], [output(700, uncommitted)], [[alice.oldKey]]);
  chain.mine([pay]);
  assert.deepEqual(chain.utxos.get(txid(pay) + ':0'), output(700, uncommitted));
});

test('independent replay verifies genesis, PoW and the complete signed block body', () => {
  const chain = beforeHeight(1);
  chain.mine([legacyPayment()]);
  const wire = JSON.parse(JSON.stringify(chain.blocks));
  const replay = Chain.replay(wire, genesis.hash);
  assert.equal(replay.tip.hash, chain.tip.hash);
  assert.deepEqual(replay.utxos, chain.utxos);
  assert.throws(() => Chain.replay(wire, '0'.repeat(64)));

  const differentNonce = structuredClone(wire);
  differentNonce[1].nonce++;
  assert.throws(() => Chain.replay(differentNonce, genesis.hash));
  const differentWitness = structuredClone(wire);
  const proof = differentWitness[1].transactions[0].witnesses[0][0];
  const bytes = Buffer.from(proof.signature, 'base64');
  bytes[0] ^= 1;
  proof.signature = bytes.toString('base64');
  assert.throws(() => Chain.replay(differentWitness, genesis.hash));
});
