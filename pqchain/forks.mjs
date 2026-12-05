import { BLOCK_WORK, Chain } from './ledger.mjs';
import { canonical } from './tx.mjs';

// With fixed difficulty, every valid block contributes the same expected work.
function chainWork(height) {
  return (height + 1) * BLOCK_WORK;
}

export class ForkStore {
  #active;
  #genesisHash;
  #blocks = new Map();
  #leaves = new Set();
  #events = [];

  constructor(genesis) {
    this.#active = new Chain(genesis);
    const verified = this.#active.tip;
    this.#genesisHash = verified.hash;
    this.#remember(verified);
  }

  get genesisHash() { return this.#genesisHash; }
  get tip() { return this.#active.tip; }
  get height() { return this.#active.height; }
  get utxos() { return this.#active.utxos; }

  hashes() { return [...this.#blocks.keys()]; }
  getBlock(hash) { return structuredClone(this.#blocks.get(hash)); }
  events() { return structuredClone(this.#events); }

  tips() {
    return [...this.#leaves].map(hash => {
      const { height } = this.#blocks.get(hash);
      return { hash, height, work: chainWork(height) };
    });
  }

  #remember(verified) {
    this.#blocks.set(verified.hash, verified);
    this.#leaves.delete(verified.prevHash);
    this.#leaves.add(verified.hash);
  }

  #pathTo(hash) {
    const path = [];
    let block = this.#blocks.get(hash);
    while (block) {
      path.push(block);
      block = this.#blocks.get(block.prevHash);
    }
    return path.reverse();
  }

  mine(txs) {
    const block = this.#active.mine(txs);
    this.#remember(block);
    return structuredClone(block);
  }

  add(candidate) {
    const known = this.#blocks.get(candidate?.hash);
    if (known) {
      if (canonical(candidate) !== canonical(known)) throw new Error('conflicting block contents');
      return;
    }
    if (!this.#blocks.has(candidate?.prevHash)) throw new Error('unknown parent');
    const oldTip = this.tip;
    if (oldTip.hash === candidate.prevHash) {
      this.#remember(this.#active.accept(candidate));
      return;
    }

    // Validate against this branch's own UTXOs and historical signature rules.
    const parentPath = this.#pathTo(candidate.prevHash);
    const branch = Chain.replay(parentPath, this.#genesisHash);
    const verified = branch.accept(candidate);
    this.#remember(verified);
    if (chainWork(branch.height) <= chainWork(this.height)) return;

    const newPath = [...parentPath, verified];
    const oldPath = this.#pathTo(oldTip.hash);
    let commonHeight = oldTip.height;
    while (oldPath[commonHeight].hash !== newPath[commonHeight].hash) commonHeight--;
    const hashes = path => path.slice(commonHeight + 1).map(block => block.hash);
    this.#events.push({
      from: oldTip.hash, to: verified.hash, commonHeight,
      detached: hashes(oldPath).reverse(), attached: hashes(newPath),
    });
    if (this.#events.length > 64) this.#events.shift();
    this.#active = branch;
  }
}
