import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ForkStore } from './forks.mjs';
import { canonical } from './tx.mjs';

function transaction(db, action) {
  db.exec('BEGIN EXCLUSIVE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const SCHEMA = `
  CREATE TABLE blocks (
    seq INTEGER PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    genesis_hash TEXT NOT NULL,
    block_count INTEGER NOT NULL CHECK (block_count >= 1),
    settings TEXT
  ) STRICT;
  PRAGMA user_version = 1;
`;

export class DurableForkStore {
  #db;
  #store;
  #pin;
  #restoredBlocks;

  constructor(dataDir, genesisOrPinnedHash) {
    const fresh = typeof genesisOrPinnedHash === 'string' ? null : new ForkStore(genesisOrPinnedHash);
    this.#pin = fresh?.genesisHash ?? genesisOrPinnedHash;
    if (!/^[0-9a-f]{64}$/.test(this.#pin)) throw new Error('invalid genesis pin');
    const path = join(dataDir, 'ledger.sqlite');
    if (!fresh && !existsSync(path)) throw new Error('new ledger requires the full genesis block');
    mkdirSync(dataDir, { recursive: true });
    this.#db = new DatabaseSync(path);
    try {
      // One process owns a node directory. SQLite releases its lock even on abrupt exit.
      this.#db.exec(`PRAGMA locking_mode = EXCLUSIVE;
                     PRAGMA synchronous = FULL;
                     PRAGMA fullfsync = ON;`);
      transaction(this.#db, () => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
        if (version === 0) {
          if (!fresh) throw new Error('new ledger requires the full genesis block');
          if (this.#db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()) {
            throw new Error('unrecognized ledger schema');
          }
          this.#db.exec(SCHEMA);
          this.#db.prepare('INSERT INTO blocks VALUES (1, ?, ?)').run(this.#pin, canonical(fresh.tip));
          this.#db.prepare('INSERT INTO metadata VALUES (1, ?, 1, NULL)').run(this.#pin);
          this.#store = fresh;
          this.#restoredBlocks = 0;
        } else {
          if (version !== 1) throw new Error('unsupported ledger format');
          const check = this.#db.prepare('PRAGMA quick_check').get();
          if (check.quick_check !== 'ok') throw new Error('SQLite ledger integrity check failed');
          this.#store = this.#replay();
          this.#restoredBlocks = this.#store.hashes().length;
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #replay() {
    const meta = this.#db.prepare('SELECT genesis_hash, block_count FROM metadata WHERE id=1').get();
    if (meta?.genesis_hash !== this.#pin) throw new Error('ledger genesis pin mismatch');
    let store;
    let count = 0;
    for (const row of this.#db.prepare('SELECT seq, hash, body FROM blocks ORDER BY seq').iterate()) {
      const block = JSON.parse(row.body);
      if (row.seq !== ++count || row.hash !== block.hash) throw new Error('invalid block journal');
      if (row.seq === 1) {
        if (block.hash !== this.#pin) throw new Error('invalid stored genesis hash');
        store = new ForkStore(block);
      } else {
        store.add(block);
      }
    }
    if (!store || count !== meta.block_count) throw new Error('incomplete block journal');
    return store;
  }

  #persist(block) {
    // The synchronous caller cannot observe the new in-memory state until the commit succeeds.
    try {
      transaction(this.#db, () => {
        this.#db.prepare('INSERT INTO blocks (hash, body) VALUES (?, ?)').run(block.hash, canonical(block));
        this.#db.prepare('UPDATE metadata SET block_count = block_count + 1 WHERE id = 1').run();
      });
    } catch (error) {
      try {
        this.#store = this.#replay();
      } catch (replayError) {
        this.close();
        throw new AggregateError([error, replayError], 'ledger write failed and could not recover state');
      }
      throw error;
    }
  }

  get restoredBlocks() { return this.#restoredBlocks; }
  get genesisHash() { return this.#store.genesisHash; }
  get tip() { return this.#store.tip; }
  get height() { return this.#store.height; }
  get utxos() { return this.#store.utxos; }
  hashes() { return this.#store.hashes(); }
  getBlock(hash) { return this.#store.getBlock(hash); }
  events() { return this.#store.events(); }
  tips() { return this.#store.tips(); }

  mine(transactions) {
    const block = this.#store.mine(transactions);
    this.#persist(block);
    return block;
  }

  add(candidate) {
    const known = this.#store.getBlock(candidate?.hash);
    this.#store.add(candidate);
    if (!known) this.#persist(this.#store.getBlock(candidate.hash));
  }

  readSettings() {
    const { settings } = this.#db.prepare('SELECT settings FROM metadata WHERE id = 1').get();
    return settings === null ? null : JSON.parse(settings);
  }

  writeSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('node settings must be an object');
    }
    this.#db.prepare('UPDATE metadata SET settings = ? WHERE id = 1').run(canonical(settings));
  }

  close() {
    this.#db?.close();
    this.#db = null;
    this.#store = null;
  }
}
