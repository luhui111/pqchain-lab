import { sha256Hex, V1, V2, verifyBytes } from './crypto.mjs';

export const NET = 'pqbtc-local-v1';
export const ACTIVATE = 3;
export const RETIRE = 5;

const HASH = /^[0-9a-f]{64}$/u;
const OUTPOINT = /^[0-9a-f]{64}:(0|[1-9][0-9]{0,9})$/u;
const MAX_INPUTS = 32;
const MAX_OUTPUTS = 32;
const MAX_TX_BYTES = 512 * 1024;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function plainObject(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactFields(object, names) {
  return plainObject(object) && Reflect.ownKeys(object).length === names.length &&
    names.every(name => Object.hasOwn(object, name));
}

// Wire values are ordinary JSON data. Reject anything JSON would silently drop or coerce.
export function canonical(value, depth = 0) {
  requireThat(depth <= 32, 'Wire value nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    requireThat(Number.isSafeInteger(value) && !Object.is(value, -0), 'Invalid wire integer');
    return String(value);
  }
  if (Array.isArray(value)) {
    requireThat(Reflect.ownKeys(value).length === value.length + 1, 'Invalid wire array');
    const items = [];
    for (let i = 0; i < value.length; i++) {
      const item = Object.getOwnPropertyDescriptor(value, i);
      requireThat(item?.enumerable && Object.hasOwn(item, 'value'), 'Invalid wire array item');
      items.push(canonical(item.value, depth + 1));
    }
    return '[' + items.join(',') + ']';
  }
  requireThat(plainObject(value), 'Invalid wire value');
  const keys = Object.keys(value).sort();
  requireThat(keys.length === Reflect.ownKeys(value).length, 'Invalid wire object properties');
  const fields = keys.map(key => {
    const prop = Object.getOwnPropertyDescriptor(value, key);
    requireThat(Object.hasOwn(prop, 'value'), 'Invalid wire object accessor');
    return JSON.stringify(key) + ':' + canonical(prop.value, depth + 1);
  });
  return '{' + fields.join(',') + '}';
}

function txBody({ net, version, inputs, outputs }) {
  return { net, version, inputs, outputs };
}

export function txid(tx) {
  return sha256Hex('pqchain/tx-id/v1\0' + canonical(txBody(tx)));
}

export function signingBytes(tx, inputIndex) {
  requireThat(Number.isSafeInteger(inputIndex) && inputIndex >= 0 && inputIndex < tx.inputs.length,
    'Invalid signing input index');
  return Buffer.from('pqchain/spend/v1\0' + canonical({ body: txBody(tx), inputIndex }), 'utf8');
}

export function makeTx(inputs, outputs) {
  return {
    net: NET, version: 1, inputs: [...inputs], outputs: structuredClone(outputs),
    witnesses: inputs.map(() => []),
  };
}

function validId(id) {
  return typeof id === 'string' && id.length === 64 && HASH.test(id);
}

function validHeight(height) {
  return Number.isSafeInteger(height) && height >= 0;
}

export function validateOutput(out, height) {
  requireThat(validHeight(height), 'Invalid block height');
  requireThat(exactFields(out, ['amount', 'lock']), 'Invalid output fields');
  requireThat(Number.isSafeInteger(out.amount) && out.amount > 0, 'Invalid output amount');
  const { lock } = out;
  if (height < ACTIVATE) {
    const ordinary = exactFields(lock, ['v', 'id']);
    const committed = exactFields(lock, ['v', 'id', 'nextId']) &&
      validId(lock.nextId) && lock.id !== lock.nextId;
    requireThat((ordinary || committed) && lock.v === 1 && validId(lock.id),
      'Expected a v1 lock, optionally with a valid distinct v2 key commitment');
  } else {
    requireThat(exactFields(lock, ['v', 'id']) && lock.v === 2 && validId(lock.id),
      'Expected a v2 lock after activation');
  }
}

export function signingPolicy(lock, height) {
  requireThat(validHeight(height), 'Invalid block height');
  if (lock.v === 2) return [[V2, lock.id]];
  requireThat(lock.v === 1, 'Unknown input lock version');
  if (height < ACTIVATE) return [[V1, lock.id]];
  if (!Object.hasOwn(lock, 'nextId')) {
    requireThat(height < RETIRE, 'Legacy output has no committed successor and missed the migration window');
    return [[V1, lock.id]];
  }
  if (height < RETIRE) return [[V1, lock.id], [V2, lock.nextId]];
  return [[V2, lock.nextId]];
}

export function validateTx(tx, utxos, height) {
  requireThat(validHeight(height), 'Invalid block height');
  requireThat(exactFields(tx, ['net', 'version', 'inputs', 'outputs', 'witnesses']) &&
    tx.net === NET && tx.version === 1, 'Invalid transaction header or network');
  const { inputs, outputs, witnesses } = tx;
  requireThat(Array.isArray(inputs) && inputs.length > 0 && inputs.length <= MAX_INPUTS,
    'Invalid number of inputs');
  requireThat(Array.isArray(outputs) && outputs.length > 0 && outputs.length <= MAX_OUTPUTS,
    'Invalid number of outputs');
  requireThat(Array.isArray(witnesses) && witnesses.length === inputs.length,
    'Expected one witness list per input');
  requireThat(Buffer.byteLength(canonical(tx)) <= MAX_TX_BYTES, 'Transaction is too large');
  requireThat(new Set(inputs).size === inputs.length, 'Duplicate input');

  let outputTotal = 0n;
  for (const out of outputs) {
    validateOutput(out, height);
    outputTotal += BigInt(out.amount);
  }
  let inputTotal = 0n;
  for (const [i, ref] of inputs.entries()) {
    requireThat(typeof ref === 'string' && OUTPOINT.test(ref) &&
      Number(ref.slice(65)) <= 0xffffffff, 'Invalid input outpoint');
    const previous = utxos.get(ref);
    requireThat(previous !== undefined, 'Unknown or spent input');
    inputTotal += BigInt(previous.amount);
    const keys = signingPolicy(previous.lock, height);
    requireThat(Array.isArray(witnesses[i]) && witnesses[i].length === keys.length,
      'Incorrect number of signatures for this input at this height');
    const bytes = signingBytes(tx, i);
    for (const [j, [alg, id]] of keys.entries()) {
      requireThat(verifyBytes(witnesses[i][j], bytes, alg, id),
        'Invalid signature for input ' + i + ' (' + alg + ')');
    }
  }
  requireThat(inputTotal === outputTotal, 'Inputs and outputs must have equal value');
  const id = txid(tx);
  return { spent: [...inputs], created: outputs.map((out, i) => [id + ':' + i, out]) };
}
