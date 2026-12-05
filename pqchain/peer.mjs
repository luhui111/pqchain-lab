import { createServer } from 'node:http';
import { resolve as resolvePath } from 'node:path';
import { sha256Hex } from './crypto.mjs';
import { DurableForkStore } from './disk-store.mjs';
import { ForkStore } from './forks.mjs';
import { MAX_BLOCK_BYTES } from './ledger.mjs';
import { canonical } from './tx.mjs';

const HOST = '127.0.0.1';
const HASH = /^[0-9a-f]{64}$/u;
const INVENTORY_LIMIT = 2 * 1024 * 1024;
let store, name, server, port, timer, inFlight;
let accounts = {};
let peers = [];
let errors = {};
let topology = new AbortController();
let dataDir = null;
let restored;
let receivedBlocks = 0;

function sortedOutputs(ledger) {
  return [...ledger.utxos].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function status() {
  const balances = Object.fromEntries(Object.keys(accounts).map(key => [key, 0]));
  const owners = new Map(Object.entries(accounts).flatMap(([owner, ids]) => ids.map(id => [id, owner])));
  const entries = sortedOutputs(store);
  for (const [, out] of entries) {
    const owner = owners.get(out.lock.id);
    if (owner !== undefined) balances[owner] += out.amount;
  }
  return {
    name, pid: process.pid, port, height: store.height, hash: store.tip.hash,
    genesisHash: store.genesisHash, balances,
    utxoDigest: sha256Hex(canonical(entries)), utxoCount: entries.length,
    knownBlocks: store.hashes().length, tips: store.tips(), reorgs: store.events(),
    peers, syncErrors: errors, dataDir, receivedBlocks, ...restored,
  };
}

function json(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serve(req, res) {
  if (req.method !== 'GET') return json(res, 405, { error: 'GET required' });
  if (req.url === '/' || req.url === '/status') return json(res, 200, status());
  if (req.url === '/inventory') {
    return json(res, 200, { genesisHash: store.genesisHash, hashes: store.hashes() });
  }
  const match = /^\/block\/([0-9a-f]{64})$/u.exec(req.url);
  const block = match && store.getBlock(match[1]);
  return block ? json(res, 200, block) : json(res, 404, { error: 'not found' });
}

async function getJson(peerPort, path, maxBytes, topologySignal) {
  const signal = AbortSignal.any([topologySignal, AbortSignal.timeout(3500)]);
  const response = await fetch(`http://${HOST}:${peerPort}${path}`, { redirect: 'error', signal });
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error(`invalid peer response at ${path} (HTTP ${response.status})`);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('peer response exceeds size limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

async function pull(peerPort, signal) {
  const inventory = await getJson(peerPort, '/inventory', INVENTORY_LIMIT, signal);
  if (inventory.genesisHash !== store.genesisHash || !Array.isArray(inventory.hashes) ||
      inventory.hashes[0] !== store.genesisHash) throw new Error('incompatible peer inventory');
  const known = new Set(store.hashes());
  for (const hash of inventory.hashes) {
    if (typeof hash !== 'string' || !HASH.test(hash)) throw new Error('invalid block ID in inventory');
    if (known.has(hash)) continue;
    const block = await getJson(peerPort, '/block/' + hash, MAX_BLOCK_BYTES, signal);
    signal.throwIfAborted();
    if (block.hash !== hash) throw new Error('block does not match requested ID');
    const isNew = !store.getBlock(hash);
    store.add(block);
    if (isNew) receivedBlocks++;
    known.add(hash);
  }
}

function synchronize() {
  if (inFlight) return inFlight;
  const signal = topology.signal;
  const targets = [...peers];
  inFlight = (async () => {
    for (const peerPort of targets) {
      if (signal.aborted) break;
      try {
        await pull(peerPort, signal);
        delete errors[peerPort];
      } catch (err) {
        if (!signal.aborted) errors[peerPort] = err.message;
      }
    }
    return { errors: { ...errors } };
  })().finally(() => { inFlight = undefined; });
  return inFlight;
}

function checkedPorts(ports, ownPort) {
  if (!Array.isArray(ports) || ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535 || p === ownPort)) {
    throw new Error('expected other loopback listening ports');
  }
  return [...new Set(ports)];
}

async function setPeers(ports) {
  const updated = checkedPorts(ports, port);
  store.writeSettings?.({ name, accounts, port, peers: updated });
  const previous = inFlight;
  peers = [];
  topology.abort();
  await previous;
  topology = new AbortController();
  peers = updated;
  errors = {};
  return peers;
}

async function initialize(msg) {
  if (store) throw new Error('peer already initialized');
  if (msg.dataDir !== undefined && (typeof msg.dataDir !== 'string' || !msg.dataDir.length)) {
    throw new Error('expected a node data directory');
  }
  const directory = msg.dataDir === undefined ? null : resolvePath(msg.dataDir);
  const initialStore = directory
    ? new DurableForkStore(directory, msg.genesis ?? msg.genesisHash)
    : new ForkStore(msg.genesis);
  const listener = createServer(serve);
  try {
    const saved = initialStore.readSettings?.();
    if (!saved && !msg.genesis) throw new Error('node settings missing for restart');
    const settings = saved ?? { name: msg.name, accounts: msg.accounts, port: 0, peers: [] };
    if (saved && msg.name !== undefined && msg.name !== saved.name) {
      throw new Error('data directory belongs to a different node name');
    }
    if (typeof settings.name !== 'string' || !settings.accounts || typeof settings.accounts !== 'object' ||
        Array.isArray(settings.accounts) || Object.values(settings.accounts).some(ids =>
          !Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !HASH.test(id)))) {
      throw new Error('invalid node identity or public account IDs');
    }
    if (saved && (!Number.isInteger(saved.port) || saved.port < 1 || saved.port > 65535)) {
      throw new Error('invalid saved node port');
    }
    const priorPeers = checkedPorts(settings.peers, settings.port);
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(settings.port, HOST, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    const boundPort = listener.address().port;
    if (!saved) initialStore.writeSettings?.({ ...settings, port: boundPort });
    restored = {
      restoredBlocks: initialStore.restoredBlocks ?? 0,
      restoredHeight: initialStore.height,
      restoredHash: initialStore.tip.hash,
      restoredDigest: sha256Hex(canonical(sortedOutputs(initialStore))),
    };
    name = settings.name;
    accounts = settings.accounts;
    dataDir = directory;
    peers = priorPeers;
    store = initialStore;
    server = listener;
    port = boundPort;
    timer = setInterval(() => { if (peers.length) void synchronize(); }, 500);
    return { port, pid: process.pid, ...restored };
  } catch (error) {
    if (listener.listening) listener.close();
    initialStore.close?.();
    throw error;
  }
}

async function command(msg) {
  if (msg.op === 'init') return initialize(msg);
  if (!store) throw new Error('initialize the peer first');
  switch (msg.op) {
    case 'peers': return setPeers(msg.ports);
    case 'sync': return synchronize();
    case 'mine': return store.mine(msg.transactions);
    case 'utxos': return [...store.utxos];
    case 'status': return status();
    case 'stop': return true;
    default: throw new Error('unknown peer command');
  }
}

// Control is private to the launcher. Peers exchange only public blocks over loopback.
let commands = Promise.resolve();
process.on('message', msg => {
  commands = commands.then(async () => {
    let reply;
    try {
      reply = { id: msg.id, result: await command(msg) };
    } catch (err) {
      reply = { id: msg.id, error: err.message };
    }
    if (process.connected) process.send(reply, () => {
      if (msg.op === 'stop' && process.connected) process.disconnect();
    });
  });
});
process.once('disconnect', async () => {
  topology.abort();
  await commands;
  clearInterval(timer);
  topology.abort();
  server?.close();
  server?.closeAllConnections();
  await inFlight;
  store?.close?.();
});
process.once('SIGTERM', () => { if (process.connected) process.disconnect(); });
