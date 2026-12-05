import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { keygen, V2 } from './crypto.mjs';
import { buildGenesis, Chain, genesisOutpoint } from './ledger.mjs';
import { makeTx, txid } from './tx.mjs';
import { createWallet, receivingLock, signTransaction } from './wallet.mjs';

function demo(savePath) {
  const alice = createWallet({ reserveNextKey: false });
  const bob = createWallet();
  const carol = createWallet();
  const output = (wallet, amount, height) => ({ amount, lock: receivingLock(wallet, height) });
  const genesis = buildGenesis([output(alice, 800, 0), output(carol, 200, 0)]);
  const miner = new Chain(genesis);
  const verifier = new Chain(structuredClone(genesis));
  const ref = (tx, index) => `${txid(tx)}:${index}`;

  function spend(inputs, allocations, keys) {
    const height = miner.height + 1;
    const outputs = allocations.map(([wallet, amount]) => output(wallet, amount, height));
    return signTransaction(makeTx(inputs, outputs), miner.utxos, height, keys);
  }

  function confirm(txs, description) {
    const block = miner.mine(txs);
    // The second validator sees only serialized public block data.
    verifier.accept(JSON.parse(JSON.stringify(block)));
    assert.equal(verifier.tip.hash, block.hash);
    const method = txs.map(tx => {
      const algorithms = tx.witnesses.flat().map(proof => proof.alg);
      return [...new Set(algorithms)].join(' + ');
    }).join(' | ');
    console.log(`高度 ${block.height}  ${description}${method ? '  [' + method + ']' : ''}`);
  }

  console.log(`创世块  ${genesis.hash}\n初始发行 1,000 枚测试币，Alice 800，Carol 200。`);
  const first = spend([genesisOutpoint(genesis, 0)], [[bob, 300], [alice, 500]], [alice.v1]);
  confirm([first], 'Alice 支付 Bob 300，找零 500');
  confirm([], '空块，推进到预定的升级边界');
  // Alice only learns the successor at activation. Bob already committed his second key.
  alice.v2 = keygen(V2);
  const change = spend([ref(first, 1)], [[alice, 500]], [alice.v1]);
  const migrate = spend([ref(first, 0)], [[bob, 300]], [bob.v1, bob.v2]);
  confirm([change, migrate], 'Alice 用旧钥匙把 500 转到刚生成的 V2 钥匙，Bob 用双签迁移 300');
  const second = spend([ref(migrate, 0)], [[alice, 75], [bob, 225]], [bob.v2]);
  confirm([second], 'Bob 从 V2 余额支付 Alice 75，找零 225');
  const late = spend([genesisOutpoint(genesis, 1)], [[carol, 200]], [carol.v2]);
  confirm([late], 'V1 退役，Carol 仅凭预先登记的 V2 钥匙取回休眠的 200');
  const third = spend([ref(second, 1)], [[carol, 25], [bob, 200]], [bob.v2]);
  confirm([third], '退役后 Bob 再支付 Carol 25，找零 200');

  const replayed = Chain.replay(verifier.blocks, genesis.hash);
  assert.deepEqual(replayed.utxos, miner.utxos);
  const balances = [alice, bob, carol].map(wallet => {
    const id = receivingLock(wallet, miner.height).id;
    return [...replayed.utxos.values()].filter(out => out.lock.id === id)
      .reduce((total, out) => total + out.amount, 0);
  });
  assert.deepEqual(balances, [575, 200, 225]);
  console.log('终态余额  Alice 575，Bob 200，Carol 225。两个验证节点与创世重放结果一致。');
  if (savePath) {
    writeFileSync(savePath, JSON.stringify(miner.blocks) + '\n', { flag: 'wx' });
    console.log(`公开区块已保存到 ${savePath}`);
  }
}

function main(args) {
  if (!args.length) return demo();
  if (args.length === 2 && args[0] === '--save') return demo(args[1]);
  if (args.length === 3 && args[0] === '--verify') {
    const blocks = JSON.parse(readFileSync(args[1], 'utf8'));
    const chain = Chain.replay(blocks, args[2]);
    console.log(`复验通过。高度 ${chain.height}，链尖 ${chain.tip.hash}，未花费输出 ${chain.utxos.size} 笔。`);
    return;
  }
  throw new Error('用法：node demo.mjs [--save 文件 | --verify 文件 已知创世哈希]');
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
