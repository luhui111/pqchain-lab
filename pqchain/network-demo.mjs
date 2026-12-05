import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { signBytes } from './crypto.mjs';
import { crashAudit } from './crash-audit.mjs';
import { buildGenesis, genesisOutpoint } from './ledger.mjs';
import { makeTx, signingBytes, txid } from './tx.mjs';
import { createWallet, receivingLock, signTransaction } from './wallet.mjs';

const { values: options } = parseArgs({ options: {
  keep: { type: 'boolean', default: false },
  report: { type: 'string' },
  'offline-c': { type: 'boolean', default: false },
  'crash-c': { type: 'boolean', default: false },
  'data-root': { type: 'string' },
  resume: { type: 'string' },
} });
const nodes = [];
let stopping = false;

function shutdown() {
  stopping = true;
  for (const node of nodes) node.child.kill('SIGTERM');
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

function launch(name) {
  const child = fork(new URL('./peer.mjs', import.meta.url), [], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
  });
  const pending = new Map();
  let sequence = 0;
  child.on('message', ({ id, result, error }) => {
    const request = pending.get(id);
    if (!request) return;
    if (error) request.reject(new Error(`${name}: ${error}`));
    else request.resolve(result);
  });
  function failed(error) {
    for (const request of pending.values()) request.reject(error);
    if (!stopping) {
      console.error(error.message);
      process.exitCode = 1;
      shutdown();
    }
  }
  child.once('error', failed);
  const exited = new Promise(resolveExit => child.once('exit', (code, signal) => {
    if (!node.plannedExit) failed(new Error(`节点 ${name} 已退出 (${signal ?? code})`));
    resolveExit({ code, signal });
  }));
  const node = {
    name, child, exited, plannedExit: false,
    async call(op, fields = {}) {
      if (!child.connected) throw new Error(`节点 ${name} 已断开`);
      const id = ++sequence;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          timer = setTimeout(() => reject(new Error(`节点 ${name} 执行 ${op} 超时`)), 15000);
          child.send({ id, op, ...fields }, error => { if (error) reject(error); });
        });
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
  nodes.push(node);
  return node;
}

async function initialize(node, fields) {
  const info = await node.call('init', fields);
  node.port = info.port;
  assert.equal(info.pid, node.child.pid);
  console.log(`节点 ${node.name}  PID ${info.pid}  http://127.0.0.1:${info.port}/status`);
  return info;
}

async function takeOffline(node, force = false) {
  const snapshot = await node.call('status');
  node.plannedExit = true;
  if (force) {
    assert.equal(node.name, 'C');
    assert.ok(node.child.kill('SIGKILL'), '未能向本次实验的 C 子进程发送 SIGKILL');
  } else {
    await node.call('stop');
  }
  let timeout;
  let exit;
  try {
    exit = await Promise.race([node.exited, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`节点 ${node.name} 未按时退出`)), 8000);
    })]);
    assert.deepEqual(exit, force ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null });
  } finally {
    clearTimeout(timeout);
  }
  nodes.splice(nodes.indexOf(node), 1);
  return { ...snapshot, exit };
}

// Only ask for status here. Peers fetch missing blocks directly over their own HTTP connections.
async function observe(condition, description) {
  const deadline = Date.now() + 15000;
  let snapshots;
  do {
    snapshots = await Promise.all(nodes.map(node => node.call('status')));
    if (condition(snapshots)) return snapshots;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error(`${description}超时：${JSON.stringify(snapshots)}`);
}

async function allAt(block) {
  const snapshots = await observe(rows => rows.every(row => row.hash === block.hash), '区块同步');
  assert.equal(new Set(snapshots.map(row => row.utxoDigest)).size, 1);
  return snapshots;
}

function connectAll(offlinePorts = []) {
  return Promise.all(nodes.map(node => node.call('peers', {
    ports: [...nodes.filter(peer => peer !== node).map(peer => peer.port), ...offlinePorts],
  })));
}

function show(title, rows) {
  console.log('\n' + title);
  console.table(rows.map(row => ({
    节点: row.name, 高度: row.height, 链尖: row.hash.slice(0, 12), ...row.balances,
  })));
}

const out = (wallet, amount, height) => ({ amount, lock: receivingLock(wallet, height) });
const ref = (tx, index) => `${txid(tx)}:${index}`;
async function payment(node, height, input, outputs, keys) {
  const utxos = new Map(await node.call('utxos'));
  return signTransaction(makeTx([input], outputs), utxos, height, keys);
}

function report(genesis, forkRows, reorgRows, finalRows) {
  const table = rows => [
    '| 节点 | 高度 | 链尖哈希 | Alice | Bob | Carol |',
    '|---|---:|---|---:|---:|---:|',
    ...rows.map(s => `| ${s.name} | ${s.height} | \`${s.hash}\` | ${s.balances.Alice} | ${s.balances.Bob} | ${s.balances.Carol} |`),
  ].join('\n');
  return [
    '# 三节点本地测试链运行记录',
    `运行时间 ${new Date().toISOString()}（UTC）。创世哈希 \`${genesis.hash}\`。`,
    '## 两个高度 3 的候选块均已传到三个节点',
    'A 和 B 从同一父块并发出块。C 先收到 A 的块。两条分支工作量相同，三个节点均保留自己先接受的分支。',
    table(forkRows),
    '## B 在自己的分支上多出一个块',
    'A 和 C 回退到共同祖先（高度 2），撤销 A 的高度 3 区块，再接入 B 的高度 3 和高度 4 区块。',
    table(reorgRows),
    '## 旧签名退役后的核账',
    '高度 5 三个节点均拒绝了仅由旧钥匙签署的测试交易。新签名交易确认后，各节点独立计算的结果如下。',
    table(finalRows),
    '### 各进程的独立核验',
    [
      '| 节点 | 进程 PID | 未花费输出数 | 完整 UTXO 集合的 SHA-256 摘要 |',
      '|---|---:|---:|---|',
      ...finalRows.map(s => `| ${s.name} | ${s.pid} | ${s.utxoCount} | \`${s.utxoDigest}\` |`),
    ].join('\n'),
  ].join('\n\n') + '\n';
}

function recoveryReport(genesis, before, startup, forkRows, offlineEnd, finalRows) {
  const c = finalRows.find(row => row.name === 'C');
  return [
    '# C 离线期间的分叉与签名升级',
    `创世块 \`${genesis.hash}\`，测试币总量 1,000。节点使用各自目录里的 ledger.sqlite。`,
    '## 真实进程退出与磁盘恢复',
    `C 在高度 ${before.height} 正常退出（PID ${before.pid}）。A、B 分别挖出高度 3 的两个候选块，两个节点在平手时各自保留本地分支。两块哈希分别为 \`${forkRows[0].hash}\` 与 \`${forkRows[1].hash}\`。B 的分支延长到高度 4 后，A 撤销了原分支的付款。高度 5，A、B 都拒绝了旧签名，随后确认新签名交易。C 在整个过程中处于关机状态。`,
    `A、B 都到达高度 ${offlineEnd[0].height} 后，新的 C 进程（PID ${startup.pid}）从原目录恢复 ${startup.restoredBlocks} 个区块，恢复高度为 ${startup.restoredHeight}，链尖 \`${startup.restoredHash}\`。与停机前相同的 UTXO 摘要为 \`${startup.restoredDigest}\`。`,
    `C 使用磁盘中保存的邻居自动补入 ${c.receivedBlocks} 个区块，其中包括未入选分支的高度 3 区块。三个节点均保存 ${c.knownBlocks} 个区块，主链高度为 ${c.height}，链尖为 \`${c.hash}\`。`,
    '## 三个进程的最终核账',
    [
      '| 节点 | PID | 高度 | Alice | Bob | Carol | 未花费输出数 |',
      '|---|---:|---:|---:|---:|---:|---:|',
      ...finalRows.map(s => `| ${s.name} | ${s.pid} | ${s.height} | ${s.balances.Alice} | ${s.balances.Bob} | ${s.balances.Carol} | ${s.utxoCount} |`),
    ].join('\n'),
    `三份未花费输出逐项一致。规范化后的 SHA-256 摘要均为 \`${c.utxoDigest}\`。\n`,
  ].join('\n\n');
}

async function resume(runDir) {
  const { genesisHash } = JSON.parse(await readFile(join(runDir, 'network.json'), 'utf8'));
  const peers = ['A', 'B', 'C'].map(launch);
  await Promise.all(peers.map(node => initialize(node, { genesisHash, dataDir: join(runDir, node.name) })));
  // Equal-work competing tips can legitimately stay split. Show exactly what was restored.
  show('从各自数据库恢复的节点状态', await Promise.all(peers.map(n => n.call('status'))));
}

async function run() {
  const crash = options['crash-c'];
  const graceful = options['offline-c'];
  if (crash && graceful) throw new Error('请选择一种 C 离线实验');
  if (options.resume) {
    if (crash || graceful || options['data-root'] || options.report) {
      throw new Error('--resume 接受已有运行目录，可搭配 --keep');
    }
    return resume(resolve(options.resume));
  }
  const offline = graceful || crash;
  const root = resolve(options['data-root'] ?? fileURLToPath(new URL('./runs/', import.meta.url)));
  await mkdir(root, { recursive: true });
  const runDir = await mkdtemp(join(root, 'run-'));
  console.log(`账本目录  ${runDir}`);
  const alice = createWallet(), bob = createWallet(), carol = createWallet();
  const accounts = Object.fromEntries(Object.entries({ Alice: alice, Bob: bob, Carol: carol })
    .map(([name, w]) => [name, [receivingLock(w, 0).id, receivingLock(w, 5).id]]));
  const genesis = buildGenesis([out(alice, 800, 0), out(carol, 200, 0)]);
  await writeFile(join(runDir, 'network.json'), JSON.stringify({ genesisHash: genesis.hash }) + '\n', { flag: 'wx' });
  const [a, b, c] = ['A', 'B', 'C'].map(launch);
  await Promise.all(nodes.map(node => initialize(node, {
    name: node.name, genesis, accounts, dataDir: join(runDir, node.name),
  })));
  assert.equal(new Set(nodes.map(n => n.port)).size, 3);
  await connectAll();
  const initialPay = await payment(a, 1, genesisOutpoint(genesis, 0),
    [out(bob, 100, 1), out(alice, 700, 1)], [alice.v1]);
  await allAt(await a.call('mine', { transactions: [initialPay] }));
  const parent = await c.call('mine', { transactions: [] });
  await allAt(parent);
  let before = graceful ? await takeOffline(c) : undefined;
  if (before) console.log(`C 已退出，PID ${before.pid}，停机高度 ${before.height}，落盘区块 ${before.knownBlocks} 个。`);

  // A temporary partition makes the same-parent race reproducible on a fast local network.
  await Promise.all(nodes.map(n => n.call('peers', { ports: [] })));
  const coin = ref(initialPay, 1);
  const aTx = await payment(a, 3, coin, [out(bob, 300, 3), out(alice, 400, 3)], [alice.v1, alice.v2]);
  const bTx = await payment(b, 3, coin, [out(carol, 250, 3), out(alice, 450, 3)], [alice.v1, alice.v2]);
  let a3, b3, preCrashUtxos;
  if (crash) {
    a3 = await a.call('mine', { transactions: [aTx] });
    // C remembers both peers on disk. B stays at the common parent until C has actually exited.
    await c.call('peers', { ports: [a.port, b.port] });
    await observe(rows => rows[2].hash === a3.hash && rows[1].hash === parent.hash, 'C 接受 A 的付款');
    preCrashUtxos = new Map(await c.call('utxos'));
    for (const [index, output] of aTx.outputs.entries()) {
      assert.deepEqual(preCrashUtxos.get(ref(aTx, index)), output);
    }
    before = await takeOffline(c, true);
    assert.equal(before.hash, a3.hash);
    assert.equal(before.knownBlocks, 4);
    assert.deepEqual(before.balances, { Alice: 400, Bob: 400, Carol: 200 });
    console.log(`C 确认了 A 的 300 枚付款和 400 枚找零。PID ${before.pid} 已由 ${before.exit.signal} 终止。`);
    b3 = await b.call('mine', { transactions: [bTx] });
  } else {
    [a3, b3] = await Promise.all([
      a.call('mine', { transactions: [aTx] }), b.call('mine', { transactions: [bTx] }),
    ]);
  }
  assert.equal(a3.prevHash, parent.hash);
  assert.equal(b3.prevHash, parent.hash);
  assert.notEqual(a3.hash, b3.hash);
  if (!offline) {
    await c.call('peers', { ports: [a.port] });
    await observe(rows => rows[2].hash === a3.hash, 'C 首次同步');
  }
  await connectAll(offline ? [c.port] : []);
  const forkRows = await observe(rows => rows.every(s =>
    [a3.hash, b3.hash].every(h => s.tips.some(t => t.hash === h))), '两条分支传播');
  for (const row of forkRows) {
    assert.equal(row.hash, row.name === 'B' ? b3.hash : a3.hash);
    assert.deepEqual(row.balances, row.name === 'B' ? { Alice: 450, Bob: 100, Carol: 450 }
      : { Alice: 400, Bob: 400, Carol: 200 });
  }
  show('高度 3，两条分支工作量相等。在线节点都已收到两个块。', forkRows);

  const pay50 = await payment(b, 4, ref(bTx, 0), [out(bob, 50, 4), out(carol, 200, 4)], [carol.v2]);
  const b4 = await b.call('mine', { transactions: [pay50] });
  const reorgRows = await allAt(b4);
  for (const row of reorgRows.filter(s => s.name !== 'B')) {
    const event = row.reorgs.at(-1);
    assert.equal(event.commonHeight, 2);
    assert.deepEqual(event.detached, [a3.hash]);
    assert.deepEqual(event.attached, [b3.hash, b4.hash]);
  }
  for (const row of reorgRows) assert.deepEqual(row.balances, { Alice: 450, Bob: 150, Carol: 400 });
  show('高度 4，在线节点收敛到 B 的分支，旧分支付款已撤销。', reorgRows);

  const dormant = genesisOutpoint(genesis, 1);
  const miner = offline ? b : c;
  const recover = await payment(miner, 5, dormant, [out(alice, 40, 5), out(carol, 160, 5)], [carol.v2]);
  const oldOnly = structuredClone(recover);
  oldOnly.witnesses = [[signBytes(carol.v1, signingBytes(oldOnly, 0))]];
  await Promise.all(nodes.map(n => assert.rejects(n.call('mine', { transactions: [oldOnly] }), /signature/i)));
  await allAt(b4);
  const bobMigration = await payment(miner, 5, ref(initialPay, 0), [out(bob, 100, 5)], [bob.v2]);
  await allAt(await miner.call('mine', { transactions: [recover, bobMigration] }));
  const pay25 = await payment(a, 6, ref(bobMigration, 0), [out(alice, 25, 6), out(bob, 75, 6)], [bob.v2]);
  const lastBlock = await a.call('mine', { transactions: [pay25] });
  const onlineEnd = await allAt(lastBlock);
  let startup;
  if (offline) {
    show('C 仍关机，A、B 已跨过签名退役高度', onlineEnd);
    const restarted = launch('C');
    startup = await initialize(restarted, { dataDir: join(runDir, 'C'), genesisHash: genesis.hash });
    assert.notEqual(startup.pid, before.pid);
    assert.equal(startup.port, before.port);
    assert.equal(startup.restoredHeight, before.height);
    assert.equal(startup.restoredHash, before.hash);
    assert.equal(startup.restoredDigest, before.utxoDigest);
    assert.equal(startup.restoredBlocks, before.knownBlocks);
    console.log(`C 新 PID ${startup.pid} 从本地重放到高度 ${startup.restoredHeight}，开始自主补块。`);
  }
  const finalRows = await allAt(lastBlock);
  if (offline) {
    const recovered = finalRows.find(s => s.name === 'C');
    assert.equal(recovered.knownBlocks, 8);
    assert.equal(recovered.receivedBlocks, recovered.knownBlocks - startup.restoredBlocks);
    assert.deepEqual(new Set(recovered.peers), new Set([a.port, b.port]));
    for (const row of finalRows) {
      assert.equal(row.knownBlocks, recovered.knownBlocks);
      assert.deepEqual(new Set(row.tips.map(t => t.hash)), new Set([a3.hash, lastBlock.hash]));
    }
    console.log(`C 从邻居验证并补入 ${recovered.receivedBlocks} 个区块，已保留两个分支。`);
  }
  const ledgers = await Promise.all(nodes.map(async n => new Map(await n.call('utxos'))));
  assert.deepEqual(ledgers[0], ledgers[1]);
  assert.deepEqual(ledgers[0], ledgers[2]);
  assert.ok(!ledgers[0].has(ref(aTx, 0)));
  for (const row of finalRows) assert.deepEqual(row.balances, { Alice: 515, Bob: 125, Carol: 360 });
  let result;
  if (crash) {
    result = crashAudit({
      genesis, before, startup, exit: before.exit, preCrashUtxos, accounts, aTx, bTx,
      pay50, recover, pay25, a3, b3, b4, finalRows, ledgers,
    });
    console.log('已核验 C 的重组记录、两笔撤销输出和胜出分支最终的每一笔未花费输出。');
  }
  show('高度 6，旧签名已退役，三份完整 UTXO 逐项一致。', finalRows);
  console.log(`UTXO 摘要 ${finalRows[0].utxoDigest}`);
  const defaultReport = crash ? 'crash-reorg.md' : 'recovery.md';
  const reportPath = options.report ?? (offline ? join(runDir, defaultReport) : undefined);
  if (reportPath) {
    result ??= offline ? recoveryReport(genesis, before, startup, forkRows, onlineEnd, finalRows)
      : report(genesis, forkRows, reorgRows, finalRows);
    await writeFile(reportPath, result, { flag: 'wx' });
    console.log(`运行记录已写入 ${reportPath}`);
  }
  if (options.keep) console.log(`三个节点继续同步。结束控制进程 ${process.pid} 可一并停止节点。`);
}

try {
  await run();
  if (!options.keep) shutdown();
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
  shutdown();
}
