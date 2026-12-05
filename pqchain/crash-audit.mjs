import assert from 'node:assert/strict';
import { sha256Hex } from './crypto.mjs';
import { canonical, txid } from './tx.mjs';

function utxoDigest(outputs) {
  const sorted = [...outputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256Hex(canonical(sorted));
}

export function crashAudit({
  genesis, before, startup, exit, preCrashUtxos, accounts, aTx, bTx,
  pay50, recover, pay25, a3, b3, b4, finalRows, ledgers,
}) {
  assert.equal(exit.signal, 'SIGKILL');
  assert.equal(exit.code, null);
  assert.notEqual(before.pid, startup.pid);
  assert.equal(before.hash, a3.hash);
  assert.equal(before.height, 3);
  assert.equal(before.knownBlocks, 4);
  assert.deepEqual(before.balances, { Alice: 400, Bob: 400, Carol: 200 });
  assert.equal(startup.restoredHash, before.hash);
  assert.equal(startup.restoredHeight, before.height);
  assert.equal(startup.restoredBlocks, before.knownBlocks);
  assert.equal(before.utxoDigest, utxoDigest(preCrashUtxos));
  assert.equal(startup.restoredDigest, before.utxoDigest);

  assert.deepEqual(finalRows.map(s => s.name), ['A', 'B', 'C']);
  assert.equal(ledgers.length, 3);
  const c = finalRows[2];
  assert.equal(c.pid, startup.pid);
  assert.equal(c.receivedBlocks, 4);
  assert.equal(c.knownBlocks, startup.restoredBlocks + c.receivedBlocks);
  assert.deepEqual(c.reorgs, [{
    from: a3.hash, to: b4.hash, commonHeight: 2,
    detached: [a3.hash], attached: [b3.hash, b4.hash],
  }]);

  // Derive the expected amount and locking condition from the scenario's named wallets.
  // A shared but incorrect state at all three nodes must also fail this check.
  function item(tx, index, owner, amount) {
    const key = `${txid(tx)}:${index}`;
    const output = { amount, lock: { v: 2, id: accounts[owner][1] } };
    assert.deepEqual(tx.outputs[index], output, `unexpected output ${key}`);
    return { key, owner, output };
  }
  const removed = [item(aTx, 0, 'Bob', 300), item(aTx, 1, 'Alice', 400)];
  for (const { key, output } of removed) {
    assert.deepEqual(preCrashUtxos.get(key), output, `missing A-branch output before crash: ${key}`);
    for (const ledger of ledgers) assert.equal(ledger.has(key), false);
  }
  const surviving = [
    item(bTx, 1, 'Alice', 450), item(pay50, 0, 'Bob', 50), item(pay50, 1, 'Carol', 200),
    item(recover, 0, 'Alice', 40), item(recover, 1, 'Carol', 160),
    item(pay25, 0, 'Alice', 25), item(pay25, 1, 'Bob', 75),
  ];
  const expected = new Map(surviving.map(({ key, output }) => [key, output]));
  assert.equal(expected.size, 7);
  const balances = { Alice: 0, Bob: 0, Carol: 0 };
  for (const { owner, output } of surviving) balances[owner] += output.amount;
  assert.deepEqual(balances, { Alice: 515, Bob: 125, Carol: 360 });
  const total = Object.values(balances).reduce((sum, amount) => sum + amount, 0);
  assert.equal(total, 1000);
  const digest = utxoDigest(expected);
  for (const [i, row] of finalRows.entries()) {
    assert.deepEqual(ledgers[i], expected, `unexpected final UTXOs at node ${row.name}`);
    assert.equal(row.utxoCount, expected.size);
    assert.equal(row.utxoDigest, digest);
    assert.deepEqual(row.balances, balances);
    assert.equal(row.height, 6);
    assert.equal(row.hash, c.hash);
    assert.deepEqual(new Set(row.tips.map(t => t.hash)), new Set([a3.hash, c.hash]));
  }

  return [
    '# C 强制停机后的分支撤销与逐笔核账',
    `创世哈希 \`${genesis.hash}\`。A、B、C 各有独立的 SQLite 账本。`,
    '## 停机前与重新启动时的账本',
    `C 在高度 ${before.height} 确认 A 分支付款并提交到磁盘，余额为 Alice 400、Bob 400、Carol 200。控制进程以 \`${exit.signal}\` 终止 C（PID ${before.pid}），并等待进程退出。`,
    `C 停机期间，B 的分支延长至高度 4，成为累计工作量更高的分支。在线的 A、B 在高度 5 拒绝旧签名，随后确认新签名付款。两节点达到高度 6 后，C 以新 PID ${startup.pid} 重启，从磁盘重放 ${startup.restoredBlocks} 个区块。恢复链尖 \`${startup.restoredHash}\`，UTXO 摘要 \`${startup.restoredDigest}\`，与强制停机前一致。`,
    '## 自动撤销 A 分支的付款',
    `C 自动补入 ${c.receivedBlocks} 个区块。收到 B 的高度 4 区块时，C 记录的共同祖先为高度 2，撤销 A 的区块 \`${a3.hash}\`，依次接入 B 的区块 \`${b3.hash}\` 和 \`${b4.hash}\`。A 的区块仍可查询，其中两笔输出已从三份主链账本移除。`,
    [
      '| 旧输出（交易 ID 与索引） | 收款人 | 停机前 C 的金额 | 重组后 A、B、C |',
      '|---|---|---:|---|',
      ...removed.map(({ key, owner, output }) => `| \`${key}\` | ${owner} | ${output.amount} | 均已撤销 |`),
    ].join('\n'),
    '## 最终七笔未花费输出',
    [
      '| 输出（交易 ID 与索引） | 收款人 | A 的金额 | B 的金额 | C 的金额 |',
      '|---|---|---:|---:|---:|',
      ...surviving.map(({ key, owner }) => `| \`${key}\` | ${owner} | ${ledgers.map(m => m.get(key).amount).join(' | ')} |`),
      `| **合计** | | **${total}** | **${total}** | **${total}** |`,
    ].join('\n'),
    `三方均在高度 ${c.height}，链尖 \`${c.hash}\`。逐项比对了交易 ID、输出索引、金额和 V2 公钥指纹。Alice 有 ${balances.Alice} 枚，Bob 有 ${balances.Bob} 枚，Carol 有 ${balances.Carol} 枚。三方 UTXO 摘要均为 \`${digest}\`。\n`,
  ].join('\n\n');
}
