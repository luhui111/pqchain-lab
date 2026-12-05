import assert from 'node:assert/strict';
import test from 'node:test';
import { ForkStore } from './forks.mjs';
import { buildGenesis, Chain, genesisOutpoint } from './ledger.mjs';
import { ACTIVATE, makeTx, RETIRE, txid } from './tx.mjs';
import { createWallet, receivingLock, signTransaction } from './wallet.mjs';

const alice = createWallet();
const bob = createWallet();
const output = (wallet, amount, height) => ({ amount, lock: receivingLock(wallet, height) });
const genesis = buildGenesis([output(alice, 1000, 0)]);
const initialCoin = genesisOutpoint(genesis, 0);

function competingBlocks() {
  const a = new ForkStore(genesis);
  const b = new ForkStore(genesis);
  const pay = (store, amount) => {
    const tx = makeTx([initialCoin], [output(bob, amount, 1), output(alice, 1000 - amount, 1)]);
    return signTransaction(tx, store.utxos, 1, [alice.v1]);
  };
  const payA = pay(a, 120);
  const payB = pay(b, 350);
  return { a, b, payA, payB, blockA: a.mine([payA]), blockB: b.mine([payB]) };
}

test('nodes keep the first accepted equal-work branch and atomically adopt the stronger branch', () => {
  const { a, b, payA, payB, blockA, blockB } = competingBlocks();
  const c = new ForkStore(genesis);
  assert.equal(blockA.prevHash, blockB.prevHash);
  assert.notEqual(blockA.hash, blockB.hash);
  a.add(blockB);
  b.add(blockA);
  c.add(blockA);
  c.add(blockB);
  assert.deepEqual([a, b, c].map(node => node.tip.hash), [blockA.hash, blockB.hash, blockA.hash]);
  for (const node of [a, b, c]) {
    const tips = node.tips();
    assert.deepEqual(new Set(tips.map(item => item.hash)), new Set([blockA.hash, blockB.hash]));
    assert.equal(tips[0].work, tips[1].work);
    assert.equal(node.events().length, 0);
  }

  const child = b.mine([]);
  a.add(child);
  c.add(child);
  const replay = Chain.replay([genesis, blockB, child], genesis.hash);
  for (const node of [a, b, c]) {
    assert.equal(node.tip.hash, child.hash);
    assert.deepEqual(node.utxos, replay.utxos);
    assert.equal(node.utxos.has(txid(payA) + ':0'), false);
    assert.equal(node.utxos.get(txid(payB) + ':0').amount, 350);
    assert.ok(node.getBlock(blockA.hash), 'detached block remains available to peers');
    const tips = node.tips();
    assert.ok(tips.find(t => t.hash === child.hash).work > tips.find(t => t.hash === blockA.hash).work);
  }
  for (const node of [a, c]) {
    const [reorg] = node.events();
    assert.equal(reorg.commonHeight, 0);
    assert.equal(reorg.from, blockA.hash);
    assert.equal(reorg.to, child.hash);
    assert.deepEqual(reorg.detached, [blockA.hash]);
    assert.deepEqual(new Set(reorg.attached), new Set([blockB.hash, child.hash]));
  }
  assert.equal(b.events().length, 0);
});

test('unknown parents can be backfilled; invalid children and repeated deliveries leave state intact', () => {
  const { a, b, blockA, blockB } = competingBlocks();
  const child = b.mine([]);
  assert.throws(() => a.add(child));
  assert.deepEqual(a.hashes(), [genesis.hash, blockA.hash]);
  a.add(blockB);
  const before = a.utxos;
  const inventory = a.hashes();
  const invalid = structuredClone(child);
  invalid.nonce += 1;
  assert.throws(() => a.add(invalid));
  assert.deepEqual(a.hashes(), inventory);
  assert.deepEqual(a.utxos, before);
  assert.equal(a.tip.hash, blockA.hash);
  a.add(child);
  const size = a.hashes().length;
  const eventCount = a.events().length;
  a.add(child);
  a.add(blockB);
  assert.equal(a.hashes().length, size);
  assert.equal(a.events().length, eventCount);
  assert.ok(a.hashes().indexOf(blockB.hash) < a.hashes().indexOf(child.hash));

  a.tip.hash = 'mutated';
  a.getBlock(blockB.hash).transactions.length = 0;
  a.utxos.clear();
  assert.deepEqual(a.getBlock(blockB.hash), blockB);
  assert.equal(a.tip.hash, child.hash);
  assert.deepEqual(a.utxos, b.utxos);
});

test('historical side branches validate signatures at their own height across activation and retirement', () => {
  const observer = new ForkStore(genesis);
  const oldBranch = new Chain(genesis);
  while (observer.height < RETIRE) observer.mine([]);
  const oldTip = observer.tip.hash;

  const first = makeTx([initialCoin], [output(bob, 1000, 1)]);
  const pay = signTransaction(first, oldBranch.utxos, 1, [alice.v1]);
  oldBranch.mine([pay]);
  while (oldBranch.height + 1 < ACTIVATE) oldBranch.mine([]);
  const migrate = makeTx([txid(pay) + ':0'], [output(bob, 1000, ACTIVATE)]);
  oldBranch.mine([signTransaction(migrate, oldBranch.utxos, ACTIVATE, [bob.v1, bob.v2])]);
  while (oldBranch.height <= RETIRE) oldBranch.mine([]);

  for (const block of oldBranch.blocks.slice(1)) {
    observer.add(block);
    if (block.height <= RETIRE) assert.equal(observer.tip.hash, oldTip);
  }
  assert.equal(observer.genesisHash, genesis.hash);
  assert.equal(observer.tip.hash, oldBranch.tip.hash);
  assert.deepEqual(observer.utxos, oldBranch.utxos);
  assert.deepEqual([...observer.utxos.values()], [output(bob, 1000, RETIRE)]);
});
