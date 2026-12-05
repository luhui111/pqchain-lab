import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DurableForkStore } from './disk-store.mjs';
import { buildGenesis, Chain, genesisOutpoint } from './ledger.mjs';
import { makeTx, txid } from './tx.mjs';
import { createWallet, receivingLock, signTransaction } from './wallet.mjs';

const alice = createWallet();
const bob = createWallet();
const out = (wallet, amount) => ({ amount, lock: receivingLock(wallet, 0) });
const genesis = buildGenesis([out(alice, 1000)]);

function directory(t) {
  const parent = mkdtempSync(join(tmpdir(), 'pqchain-disk-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function walletPayment(chain, amount) {
  const tx = makeTx([genesisOutpoint(genesis, 0)], [out(bob, amount), out(alice, 1000 - amount)]);
  return signTransaction(tx, chain.utxos, 1, [alice.v1]);
}

test('restart restores first-seen ties and replays a stronger branch with its original transactions', t => {
  const dir = directory(t);
  const other = new Chain(genesis);
  const sidePay = walletPayment(other, 73);
  const side = other.mine([sidePay]);
  const extension = other.mine([]);
  let store = new DurableForkStore(dir, genesis);
  try {
    const pay = walletPayment(store, 45);
    const first = store.mine([pay]);
    store.add(side);
    store.close();
    store = new DurableForkStore(dir, genesis.hash);
    assert.equal(store.restoredBlocks, 3);
    assert.equal(store.tip.hash, first.hash);
    assert.deepEqual(store.hashes(), [genesis.hash, first.hash, side.hash]);
    assert.deepEqual(store.getBlock(side.hash), side);
    assert.equal(store.utxos.get(txid(pay) + ':0').amount, 45);

    store.add(extension);
    assert.deepEqual(store.utxos, other.utxos);
    store.close();
    store = new DurableForkStore(dir, genesis.hash);
    assert.equal(store.restoredBlocks, 4);
    assert.equal(store.tip.hash, extension.hash);
    assert.deepEqual(store.utxos, other.utxos);
    assert.equal(store.utxos.has(txid(pay) + ':0'), false);
    assert.equal(store.utxos.get(txid(sidePay) + ':0').amount, 73);
    assert.deepEqual(new Set(store.tips().map(x => x.hash)), new Set([first.hash, extension.hash]));
  } finally {
    store.close();
  }
});

test('invalid blocks and duplicate deliveries do not change the disk inventory', t => {
  const dir = directory(t);
  const producer = new Chain(genesis);
  const valid = producer.mine([walletPayment(producer, 25)]);
  const child = producer.mine([]);
  let store = new DurableForkStore(dir, genesis);
  try {
    assert.throws(() => store.add(child));
    store.add(valid);
    store.add(valid);
    const modified = structuredClone(child);
    modified.nonce++;
    assert.throws(() => store.add(modified));
    assert.throws(() => store.mine([valid.transactions[0]]));
    store.close();
    store = new DurableForkStore(dir, genesis.hash);
    assert.deepEqual(store.hashes(), [genesis.hash, valid.hash]);
    assert.equal(store.restoredBlocks, 2);
    assert.deepEqual(store.tip, valid);
  } finally {
    store.close();
  }
});

test('node directories isolate their ledgers and settings and reject a different genesis', t => {
  const dir = directory(t);
  const aDir = join(dir, 'A'), bDir = join(dir, 'B');
  const a = new DurableForkStore(aDir, genesis);
  const b = new DurableForkStore(bDir, genesis);
  const config = { name: 'A', port: 30001, accounts: {}, peers: [30002] };
  try {
    a.mine([]);
    a.writeSettings({ ...config, peers: [] });
    a.writeSettings(config);
    assert.equal(b.height, 0);
    assert.equal(b.readSettings(), null);
    assert.throws(() => new DurableForkStore(aDir, genesis.hash));
  } finally {
    a.close();
    b.close();
  }
  const otherGenesis = buildGenesis([out(bob, 1000)]);
  assert.throws(() => new DurableForkStore(aDir, otherGenesis));
  assert.throws(() => new DurableForkStore(aDir, otherGenesis.hash));
  const restored = new DurableForkStore(aDir, genesis.hash);
  try {
    assert.equal(restored.height, 1);
    assert.deepEqual(restored.readSettings(), config);
  } finally {
    restored.close();
  }
});

test('a process killed immediately after a successful write can recover that exact tip', t => {
  const dir = directory(t);
  new DurableForkStore(dir, genesis).close();
  const moduleUrl = new URL('./disk-store.mjs', import.meta.url).href;
  const script = `
    import { writeSync } from 'node:fs';
    import { DurableForkStore } from ${JSON.stringify(moduleUrl)};
    const store = new DurableForkStore(process.argv[1], process.argv[2]);
    const block = store.mine([]);
    writeSync(1, block.hash);
    process.kill(process.pid, 'SIGKILL');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir, genesis.hash],
    { timeout: 10000, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.match(child.stdout, /^[0-9a-f]{64}$/);
  const recovered = new DurableForkStore(dir, genesis.hash);
  try {
    assert.equal(recovered.height, 1);
    assert.equal(recovered.tip.hash, child.stdout);
    assert.equal(recovered.restoredBlocks, 2);
  } finally {
    recovered.close();
  }
});

test('a rejected disk write restores the previous in-memory tip and block inventory', t => {
  const dir = directory(t);
  new DurableForkStore(dir, genesis).close();
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
  try {
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON blocks BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  } finally {
    db.close();
  }
  const store = new DurableForkStore(dir, genesis.hash);
  try {
    const before = store.utxos;
    assert.throws(() => store.mine([walletPayment(store, 90)]), /fixture write failure/);
    assert.equal(store.tip.hash, genesis.hash);
    assert.deepEqual(store.hashes(), [genesis.hash]);
    assert.deepEqual(store.utxos, before);
  } finally {
    store.close();
  }
  const restored = new DurableForkStore(dir, genesis.hash);
  try {
    assert.equal(restored.restoredBlocks, 1);
    assert.equal(restored.tip.hash, genesis.hash);
  } finally {
    restored.close();
  }
});

test('a well-formed SQLite database containing a corrupted block fails consensus replay', t => {
  const dir = directory(t);
  const store = new DurableForkStore(dir, genesis);
  let block;
  try {
    block = store.mine([]);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
  try {
    db.prepare('UPDATE blocks SET body = ? WHERE hash = ?')
      .run(JSON.stringify({ ...block, nonce: block.nonce + 1 }), block.hash);
  } finally {
    db.close();
  }
  assert.throws(() => new DurableForkStore(dir, genesis.hash), /hash mismatch/);
});
