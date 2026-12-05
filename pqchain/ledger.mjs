import { createHash, randomInt } from 'node:crypto';
import { NET, canonical, txid, validateOutput, validateTx } from './tx.mjs';

export const SUPPLY = 1000;
export const MAX_BLOCK_BYTES = 1024 * 1024;
const POW_PREFIX = '00';
export const BLOCK_WORK = 16 ** POW_PREFIX.length;
const ZERO_HASH = '0'.repeat(64);
const HASH = /^[0-9a-f]{64}$/;
const BLOCK_FIELDS = ['allocations', 'hash', 'height', 'network', 'nonce', 'prevHash', 'transactions'];

function digest(domain, value) {
  return createHash('sha256').update(domain).update('\0').update(value).digest('hex');
}

function bodyDigest(block) {
  const bytes = canonical({ allocations: block.allocations, transactions: block.transactions });
  // The complete block includes a header; enforce the full size again on acceptance.
  if (Buffer.byteLength(bytes) > MAX_BLOCK_BYTES) throw new Error('block exceeds size limit');
  return digest('pqbtc/block-body/v1', bytes);
}

function headerHash(block, bodyHash) {
  const { height, network, nonce, prevHash } = block;
  return digest('pqbtc/block-header/v1', canonical({ bodyHash, height, network, nonce, prevHash }));
}

function solveBlock(height, prevHash, transactions, allocations) {
  // Keep genesis reproducible. Independent miners explore different nonce ranges.
  const nonce = height === 0 ? 0 : randomInt(2 ** 44);
  const block = { network: NET, height, prevHash, nonce, hash: '', transactions, allocations };
  const bodyHash = bodyDigest(block);
  for (; block.nonce < Number.MAX_SAFE_INTEGER; block.nonce++) {
    block.hash = headerHash(block, bodyHash);
    if (block.hash.startsWith(POW_PREFIX)) return block;
  }
  throw new Error('proof-of-work nonce exhausted');
}

function verifyBlock(candidate, height, prevHash) {
  if (!candidate || typeof candidate !== 'object' ||
      Object.keys(candidate).sort().join('|') !== BLOCK_FIELDS.join('|')) {
    throw new Error('unexpected block fields');
  }
  if (candidate.network !== NET || candidate.height !== height || candidate.prevHash !== prevHash) {
    throw new Error('block does not extend the expected network and tip');
  }
  if (!Number.isSafeInteger(candidate.nonce) || candidate.nonce < 0 ||
      typeof candidate.hash !== 'string' || !HASH.test(candidate.hash) ||
      !candidate.hash.startsWith(POW_PREFIX)) throw new Error('invalid proof of work');
  if (!Array.isArray(candidate.transactions) || !Array.isArray(candidate.allocations)) {
    throw new Error('invalid block body');
  }
  if (height === 0 && (candidate.transactions.length || !candidate.allocations.length)) {
    throw new Error('genesis must contain allocations only');
  }
  if (height > 0 && candidate.allocations.length) throw new Error('issuance outside genesis');

  // Snapshot canonical network bytes so a caller cannot alter verified transactions later.
  const wire = canonical(candidate);
  if (Buffer.byteLength(wire) > MAX_BLOCK_BYTES) throw new Error('block exceeds size limit');
  const block = JSON.parse(wire);
  if (headerHash(block, bodyDigest(block)) !== block.hash) throw new Error('block hash mismatch');
  return block;
}

function validateAllocations(allocations) {
  if (!Array.isArray(allocations) || allocations.length === 0 || allocations.length > SUPPLY) {
    throw new Error('invalid genesis allocations');
  }
  let total = 0n;
  for (const output of allocations) {
    validateOutput(output, 0);
    total += BigInt(output.amount);
  }
  if (total !== BigInt(SUPPLY)) throw new Error(`genesis must allocate exactly ${SUPPLY} units`);
}

export function buildGenesis(outputs) {
  validateAllocations(outputs);
  return solveBlock(0, ZERO_HASH, [], structuredClone(outputs));
}

function genesisId(genesis) {
  return digest('pqbtc/genesis-outpoints/v1', genesis.hash);
}

export function genesisOutpoint(genesis, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= genesis.allocations.length) {
    throw new Error('invalid genesis output index');
  }
  return `${genesisId(genesis)}:${index}`;
}

export class Chain {
  #blocks = [];
  #utxos = new Map();
  #seenIds = new Set();

  constructor(genesis) {
    const block = verifyBlock(genesis, 0, ZERO_HASH);
    validateAllocations(block.allocations);
    this.#seenIds.add(genesisId(block));
    block.allocations.forEach((out, index) => this.#utxos.set(genesisOutpoint(block, index), out));
    this.#blocks.push(block);
  }

  get height() { return this.#blocks.length - 1; }
  get tip() { return structuredClone(this.#blocks.at(-1)); }
  get blocks() { return structuredClone(this.#blocks); }
  get utxos() { return structuredClone(this.#utxos); }

  mine(transactions) {
    const block = solveBlock(this.height + 1, this.#blocks.at(-1).hash, transactions, []);
    return this.accept(block);
  }

  accept(candidate) {
    const block = verifyBlock(candidate, this.height + 1, this.#blocks.at(-1).hash);
    const next = new Map(this.#utxos);
    const added = new Set();
    for (const tx of block.transactions) {
      const { spent, created } = validateTx(tx, next, block.height);
      const id = txid(tx);
      if (this.#seenIds.has(id) || added.has(id)) throw new Error('duplicate transaction');
      added.add(id);
      for (const outpoint of spent) {
        if (!next.delete(outpoint)) throw new Error('input already spent');
      }
      for (const [outpoint, output] of created) {
        if (next.has(outpoint)) throw new Error('duplicate output');
        next.set(outpoint, output);
      }
    }
    // Commit once, after every transaction has passed against the staged UTXO view.
    this.#utxos = next;
    for (const id of added) this.#seenIds.add(id);
    this.#blocks.push(block);
    return structuredClone(block);
  }

  static replay(blocks, expectedGenesisHash) {
    if (!Array.isArray(blocks) || !blocks.length || typeof expectedGenesisHash !== 'string' ||
        !HASH.test(expectedGenesisHash) || blocks[0]?.hash !== expectedGenesisHash) {
      throw new Error('genesis mismatch: replay requires a pinned genesis hash');
    }
    const chain = new Chain(blocks[0]);
    for (let i = 1; i < blocks.length; i++) chain.accept(blocks[i]);
    return chain;
  }
}
