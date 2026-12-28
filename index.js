'use strict';

/**
 * js-object-serializer
 *
 * Turns JavaScript values into JSON and back without losing what plain JSON loses:
 * class instances (their prototype and methods), Date, Map, Set, RegExp, BigInt,
 * typed arrays, errors, undefined, NaN/Infinity/-0, shared references and cycles.
 *
 * A prototype can't be written to JSON, so each class instance is stored with the
 * name its class was registered under. On the way back the name is looked up in the
 * registry and the prototype is reattached with Object.create(). The constructor is
 * only called for classes registered with the `construct` option.
 */

const TYPE = '$type';
const VERSION = '$version'; // only written when it isn't 1
const HASH = '$hash'; // only written with detectChanges
const VALUE = '$value';
const ID = '$id';
const REF = '$ref';

// Own properties that native errors keep non-enumerable but that we still want to keep.
const ERROR_FIELDS = ['message', 'stack', 'cause', 'errors'];

const SPECIAL_NUMBERS = { NaN: NaN, Infinity: Infinity, '-Infinity': -Infinity, '-0': -0 };

const PENDING = Symbol('pending');

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isVersion = (value) => Number.isSafeInteger(value) && value >= 1;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Plain assignment would run the `__proto__` setter instead of creating a key.
function setOwn(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

// Used on restored class instances so setters on their prototype are never triggered.
function defineField(target, key, value, enumerable) {
  Object.defineProperty(target, key, { value, writable: true, enumerable, configurable: true });
}

function className(proto) {
  const ctor = proto !== null && hasOwn(proto, 'constructor') ? proto.constructor : undefined;
  return typeof ctor === 'function' && ctor.name ? ctor.name : '(anonymous class)';
}

// ---------------------------------------------------------------------------
// Error paths such as `$.users[0].address`
// ---------------------------------------------------------------------------

class Label {
  constructor(text) {
    this.text = text;
  }
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function formatPath(path) {
  let out = '$';
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`;
    else if (segment instanceof Label) out += segment.text;
    else out += IDENTIFIER.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base64 (no Buffer/btoa so it runs the same in Node, browsers and workers)
// ---------------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128);
for (let i = 0; i < B64.length; i++) B64_LOOKUP[B64.charCodeAt(i)] = i;
const B64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function toBase64(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  if (bytes.length - i === 1) {
    const n = bytes[i] << 16;
    out += B64[n >> 18] + B64[(n >> 12) & 63] + '==';
  } else if (bytes.length - i === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
  }
  return out;
}

function fromBase64(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !B64_PATTERN.test(text)) return null;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const length = (text.length / 4) * 3 - padding;
  const bytes = new Uint8Array(length);
  let j = 0;
  for (let i = 0; i < text.length; i += 4) {
    const n =
      (B64_LOOKUP[text.charCodeAt(i)] << 18) |
      (B64_LOOKUP[text.charCodeAt(i + 1)] << 12) |
      (B64_LOOKUP[text.charCodeAt(i + 2)] << 6) |
      B64_LOOKUP[text.charCodeAt(i + 3)];
    bytes[j++] = n >> 16;
    if (j < length) bytes[j++] = (n >> 8) & 255;
    if (j < length) bytes[j++] = n & 255;
  }
  return bytes;
}

const bytesOf = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

// ---------------------------------------------------------------------------
// Built-in types
//
// Each descriptor has:
//   kind    what `$value` holds: 'leaf' | 'props' | 'items' | 'pairs'
//   encode  (encoder, node, value) => void, fills node.$value
//   decode  (decoder, payload, id) => value, must call decoder.track(id, value)
//           before decoding children so cycles resolve
// ---------------------------------------------------------------------------

const builtins = new Map(); // type name -> descriptor
const builtinsByProto = new Map(); // prototype -> descriptor

function defineBuiltin(name, ctor, descriptor) {
  descriptor.name = name;
  descriptor.ctor = typeof ctor === 'function' ? ctor : null;
  builtins.set(name, descriptor);
  if (descriptor.ctor !== null) builtinsByProto.set(descriptor.ctor.prototype, descriptor);
}

defineBuiltin('Date', Date, {
  kind: 'leaf',
  encode(enc, node, date) {
    node[VALUE] = Number.isNaN(date.getTime()) ? null : date.toISOString();
  },
  decode(dec, payload, id) {
    if (payload !== null && typeof payload !== 'string') throw dec.invalid('Date');
    const date = new Date(payload === null ? NaN : payload);
    if (payload !== null && Number.isNaN(date.getTime())) throw dec.invalid('Date');
    return dec.track(id, date);
  },
});

defineBuiltin('RegExp', RegExp, {
  kind: 'leaf',
  encode(enc, node, regexp) {
    node[VALUE] = { source: regexp.source, flags: regexp.flags };
  },
  decode(dec, payload, id) {
    if (!isObject(payload) || typeof payload.source !== 'string' || typeof payload.flags !== 'string') {
      throw dec.invalid('RegExp');
    }
    return dec.track(id, dec.construct('RegExp', () => new RegExp(payload.source, payload.flags)));
  },
});

defineBuiltin('Map', Map, {
  kind: 'pairs',
  encode(enc, node, map) {
    const entries = [];
    node[VALUE] = entries;
    let i = 0;
    for (const [key, value] of map) {
      const pair = [null, null];
      entries.push(pair);
      enc.child(pair, 0, key, new Label(`.<map key ${i}>`));
      enc.child(pair, 1, value, new Label(`.<map value ${i}>`));
      i++;
    }
  },
  decode(dec, payload, id) {
    if (!Array.isArray(payload)) throw dec.invalid('Map');
    const map = dec.track(id, new Map());
    for (let i = 0; i < payload.length; i++) {
      const pair = payload[i];
      if (!Array.isArray(pair) || pair.length !== 2) throw dec.invalid('Map');
      const key = dec.child(pair[0], new Label(`.<map key ${i}>`));
      map.set(key, dec.child(pair[1], new Label(`.<map value ${i}>`)));
    }
    return map;
  },
});

defineBuiltin('Set', Set, {
  kind: 'items',
  encode(enc, node, set) {
    const items = [];
    node[VALUE] = items;
    let i = 0;
    for (const item of set) {
      items.push(null);
      enc.child(items, i, item, new Label(`.<set item ${i}>`));
      i++;
    }
  },
  decode(dec, payload, id) {
    if (!Array.isArray(payload)) throw dec.invalid('Set');
    const set = dec.track(id, new Set());
    for (let i = 0; i < payload.length; i++) set.add(dec.child(payload[i], new Label(`.<set item ${i}>`)));
    return set;
  },
});

defineBuiltin('URL', globalThis.URL, {
  kind: 'leaf',
  encode(enc, node, url) {
    node[VALUE] = url.href;
  },
  decode(dec, payload, id) {
    if (typeof payload !== 'string' || typeof URL !== 'function') throw dec.invalid('URL');
    return dec.track(id, dec.construct('URL', () => new URL(payload)));
  },
});

function defineBinary(name, ctor, fromBytes) {
  defineBuiltin(name, ctor, {
    kind: 'leaf',
    encode(enc, node, value) {
      node[VALUE] = toBase64(value instanceof ArrayBuffer ? new Uint8Array(value) : bytesOf(value));
    },
    decode(dec, payload, id) {
      const bytes = fromBase64(payload);
      if (bytes === null) throw dec.invalid(name);
      const value = fromBytes(bytes);
      if (value === null) throw dec.invalid(name);
      return dec.track(id, value);
    },
  });
}

defineBinary('ArrayBuffer', ArrayBuffer, (bytes) => bytes.buffer);
defineBinary('DataView', DataView, (bytes) => new DataView(bytes.buffer));

// Typed arrays are stored as their raw bytes, in the platform's (in practice little-endian) byte order.
for (const name of [
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]) {
  const ctor = globalThis[name];
  defineBinary(name, ctor, (bytes) => {
    if (typeof ctor !== 'function' || bytes.byteLength % ctor.BYTES_PER_ELEMENT !== 0) return null;
    return new ctor(bytes.buffer);
  });
}

// Node's Buffer; becomes a Uint8Array where Buffer doesn't exist.
const NodeBuffer = typeof globalThis.Buffer === 'function' ? globalThis.Buffer : null;
defineBinary('Buffer', NodeBuffer, (bytes) =>
  NodeBuffer !== null ? NodeBuffer.from(bytes.buffer, 0, bytes.byteLength) : bytes
);

const AggregateErrorCtor = typeof globalThis.AggregateError === 'function' ? globalThis.AggregateError : null;

// Builds a genuine error object whose prototype comes from `newTarget`, without running newTarget's constructor.
function createError(base, newTarget) {
  return Reflect.construct(base, base === AggregateErrorCtor ? [[]] : [], newTarget);
}

for (const ctor of [Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateErrorCtor]) {
  if (ctor === null) continue;
  defineBuiltin(ctor.name, ctor, {
    kind: 'props',
    error: true,
    encode(enc, node, error) {
      enc.fields(node, error, null);
      // An unregistered subclass is stored as its nearest built-in error, so keep its name.
      if (!hasOwn(error, 'name') && error.name !== ctor.prototype.name) {
        enc.child(node[VALUE], 'name', error.name, 'name');
      }
    },
    decode(dec, payload, id) {
      return dec.fields(dec.track(id, createError(ctor, ctor)), payload);
    },
  });
}

function nearestBuiltinError(proto) {
  for (let p = proto; p !== null; p = Object.getPrototypeOf(p)) {
    const builtin = builtinsByProto.get(p);
    if (builtin !== undefined && builtin.error) return builtin;
  }
  return undefined;
}

// Types handled by the format itself, on top of the built-ins above.
const RESERVED_NAMES = new Set(['Object', 'Array', 'Number', 'BigInt', 'undefined', ...builtins.keys()]);

// Classes extending these can't be rebuilt with Object.create(); they need custom hooks.
const TypedArray = Object.getPrototypeOf(Int8Array);
const HOOK_ONLY_BASES = [Array, Map, Set, WeakMap, WeakSet, Date, RegExp, Promise, ArrayBuffer, DataView, TypedArray];
HOOK_ONLY_BASES.push(Number, String, Boolean);
if (typeof SharedArrayBuffer === 'function') HOOK_ONLY_BASES.push(SharedArrayBuffer);
if (typeof URL === 'function') HOOK_ONLY_BASES.push(URL);

// Built-ins that have no useful JSON form. Suggesting to register them would be misleading.
const UNSUPPORTED = new Set(
  [Promise, WeakMap, WeakSet, Number, String, Boolean, Symbol, BigInt].map((ctor) => ctor.prototype)
);
if (typeof SharedArrayBuffer === 'function') UNSUPPORTED.add(SharedArrayBuffer.prototype);

// ---------------------------------------------------------------------------
// Class fingerprints, for detectChanges
// ---------------------------------------------------------------------------

const sourceOf = (fn) => Function.prototype.toString.call(fn);

// The source of a class and its parents, up to the first built-in one.
function classSource(cls) {
  const parts = [];
  for (let proto = cls.prototype; proto !== null; proto = Object.getPrototypeOf(proto)) {
    const ctor = hasOwn(proto, 'constructor') ? proto.constructor : proto === cls.prototype ? cls : undefined;
    if (typeof ctor === 'function') {
      const source = sourceOf(ctor);
      if (/\{\s*\[native code\]\s*\}\s*$/.test(source)) break;
      parts.push(source);
      if (source.startsWith('class')) continue;
    }
    // Methods added to a prototype by hand aren't part of the constructor's source.
    for (const key of Object.getOwnPropertyNames(proto).sort()) {
      const { value, get, set } = Object.getOwnPropertyDescriptor(proto, key);
      for (const fn of [value, get, set]) {
        if (typeof fn === 'function' && fn !== ctor) parts.push(`${key}:${sourceOf(fn)}`);
      }
    }
  }
  return parts.join('\n').replace(/\r\n/g, '\n');
}

// 32-bit FNV-1a. It only has to notice accidental changes, not resist deliberate ones.
function hashText(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function classHash(entry) {
  if (entry.hash === null) entry.hash = hashText(classSource(entry.cls));
  return entry.hash;
}

function warnChanged({ name }) {
  console.warn(`js-object-serializer: class "${name}" has changed since this data was saved`);
}

// ---------------------------------------------------------------------------
// Encoding: value -> JSON-safe tree
// ---------------------------------------------------------------------------

class Encoder {
  constructor(serializer) {
    this.serializer = serializer;
    this.seen = new Map(); // object -> { holder, key, id, busy }
    this.nextId = 1;
    this.path = [];
  }

  run(value) {
    const box = { root: null };
    this.put(box, 'root', value);
    return box.root;
  }

  child(holder, key, value, segment) {
    this.path.push(segment);
    this.put(holder, key, value);
    this.path.pop();
  }

  // Writes the encoded form of `value` to holder[key]. Containers are placed in their
  // holder before their children are encoded, so a cycle back to them can be detected.
  put(holder, key, value) {
    switch (typeof value) {
      case 'string':
      case 'boolean':
        setOwn(holder, key, value);
        return;
      case 'number':
        if (Number.isFinite(value) && !Object.is(value, -0)) {
          setOwn(holder, key, value);
        } else {
          setOwn(holder, key, { [TYPE]: 'Number', [VALUE]: Object.is(value, -0) ? '-0' : String(value) });
        }
        return;
      case 'bigint':
        setOwn(holder, key, { [TYPE]: 'BigInt', [VALUE]: value.toString() });
        return;
      case 'undefined':
        setOwn(holder, key, { [TYPE]: 'undefined' });
        return;
      case 'object':
        if (value === null) {
          setOwn(holder, key, null);
          return;
        }
        break;
      case 'function':
        throw this.error(
          'Cannot serialize a function. Leave it out with register(YourClass, { exclude: [...] }) ' +
            'or write serialize/deserialize hooks'
        );
      default:
        throw this.error(`Cannot serialize a ${typeof value}`);
    }

    const record = this.seen.get(value);
    if (record !== undefined) {
      setOwn(holder, key, { [REF]: this.idFor(record) });
      return;
    }
    this.seen.set(value, { holder, key, id: 0, busy: false });
    this.object(holder, key, value);
  }

  // Gives an already-encoded object an `$id` the first time it is seen again.
  idFor(record) {
    if (record.busy) {
      throw this.error(
        'Circular reference through a custom serialize hook: the value returned by serialize() ' +
          'refers back to the instance being serialized'
      );
    }
    if (record.id === 0) {
      record.id = this.nextId++;
      const node = record.holder[record.key];
      if (isObject(node) && hasOwn(node, TYPE)) {
        // Re-add $value so the id sits right after $type in the output, where it's easy to spot.
        const hasValue = hasOwn(node, VALUE);
        const payload = node[VALUE];
        delete node[VALUE];
        node[ID] = record.id;
        if (hasValue) node[VALUE] = payload;
      } else {
        setOwn(record.holder, record.key, {
          [TYPE]: Array.isArray(node) ? 'Array' : 'Object',
          [ID]: record.id,
          [VALUE]: node,
        });
      }
    }
    return record.id;
  }

  object(holder, key, value) {
    const proto = Object.getPrototypeOf(value);

    const entry = this.serializer._byProto.get(proto);
    if (entry !== undefined) return this.instance(holder, key, value, entry);

    if (proto === Object.prototype || proto === null) return this.plain(holder, key, value);
    if (proto === Array.prototype) return this.array(holder, key, value);

    let builtin = builtinsByProto.get(proto);
    if (builtin === undefined && value instanceof Error) builtin = nearestBuiltinError(proto);
    if (builtin !== undefined) {
      const node = { [TYPE]: builtin.name };
      setOwn(holder, key, node);
      builtin.encode(this, node, value);
      return;
    }

    if (UNSUPPORTED.has(proto)) throw this.error(`Cannot serialize a ${className(proto)} object`);

    // Contents of a Map subclass and the like aren't in own properties, so storing it as plain would lose them.
    const storable = !HOOK_ONLY_BASES.some((base) => value instanceof base);
    if (storable && this.serializer._onUnregistered === 'plain') return this.plain(holder, key, value);
    const name = className(proto);
    throw this.error(`Cannot serialize an instance of unregistered class ${name}. Register it first: register(${name})`);
  }

  plain(holder, key, value) {
    const out = {};
    // A plain object that happens to use our reserved keys is wrapped so it isn't mistaken for a tag.
    setOwn(holder, key, hasOwn(value, TYPE) || hasOwn(value, REF) ? { [TYPE]: 'Object', [VALUE]: out } : out);
    for (const k of Object.keys(value)) this.child(out, k, value[k], k);
  }

  array(holder, key, value) {
    const out = [];
    setOwn(holder, key, out);
    for (let i = 0; i < value.length; i++) this.child(out, i, value[i], i);
  }

  instance(holder, key, value, entry) {
    const node = { [TYPE]: entry.name };
    if (entry.version !== 1) node[VERSION] = entry.version;
    if (this.serializer._detectChanges) node[HASH] = classHash(entry);
    setOwn(holder, key, node);
    if (entry.serialize === null) {
      this.fields(node, value, entry.exclude);
      return;
    }
    const record = this.seen.get(value);
    record.busy = true;
    this.child(node, VALUE, entry.serialize(value), new Label(`.<${entry.name} data>`));
    record.busy = false;
  }

  // Own enumerable string-keyed properties, plus the non-enumerable ones errors carry.
  fields(node, value, exclude) {
    const out = {};
    node[VALUE] = out;
    for (const k of Object.keys(value)) {
      if (exclude === null || !exclude.has(k)) this.child(out, k, value[k], k);
    }
    if (value instanceof Error) {
      for (const k of ERROR_FIELDS) {
        if (k in value && !hasOwn(out, k) && (exclude === null || !exclude.has(k))) {
          this.child(out, k, value[k], k);
        }
      }
    }
  }

  error(message) {
    return new TypeError(`${message} (at ${formatPath(this.path)})`);
  }
}

// ---------------------------------------------------------------------------
// Decoding: JSON-safe tree -> value
// ---------------------------------------------------------------------------

function payloadKind(serializer, type) {
  if (type === 'Object') return 'props';
  if (type === 'Array') return 'items';
  const entry = serializer._byName.get(type);
  if (entry !== undefined) return entry.deserialize !== null ? 'node' : 'props';
  const builtin = builtins.get(type);
  return builtin !== undefined ? builtin.kind : 'leaf';
}

// Maps every `$id` to the node that defines it. Only needed when a `$ref` shows up before its
// definition, which happens when something reorders keys (e.g. Postgres jsonb, Go maps, `jq -S`).
function indexIds(serializer, root) {
  const index = new Map();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (hasOwn(node, REF)) continue;
    if (!hasOwn(node, TYPE)) {
      for (const k of Object.keys(node)) stack.push(node[k]);
      continue;
    }
    if (hasOwn(node, ID) && !index.has(node[ID])) index.set(node[ID], node);
    const payload = node[VALUE];
    switch (payloadKind(serializer, node[TYPE])) {
      case 'node':
        stack.push(payload);
        break;
      case 'props':
        if (isObject(payload)) for (const k of Object.keys(payload)) stack.push(payload[k]);
        break;
      case 'items':
        if (Array.isArray(payload)) for (const item of payload) stack.push(item);
        break;
      case 'pairs':
        if (Array.isArray(payload)) for (const pair of payload) if (Array.isArray(pair)) stack.push(...pair);
        break;
    }
  }
  return index;
}

class Decoder {
  constructor(serializer, root) {
    this.serializer = serializer;
    this.root = root;
    this.refs = new Map(); // $id -> decoded value
    this.owners = new Map(); // $id -> node that defined it
    this.index = null;
    this.changed = new Set(); // entries already reported to onChange
    this.path = [];
  }

  run() {
    return this.value(this.root);
  }

  child(node, segment) {
    this.path.push(segment);
    const value = this.value(node);
    this.path.pop();
    return value;
  }

  value(node) {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return this.items([], node);
    if (hasOwn(node, REF)) return this.ref(node[REF]);
    if (hasOwn(node, TYPE)) return this.tagged(node);
    return this.plain({}, node);
  }

  items(target, list) {
    for (let i = 0; i < list.length; i++) target.push(this.child(list[i], i));
    return target;
  }

  plain(target, props) {
    for (const k of Object.keys(props)) setOwn(target, k, this.child(props[k], k));
    return target;
  }

  tagged(node) {
    const type = node[TYPE];
    const payload = node[VALUE];

    let id;
    if (hasOwn(node, ID)) {
      id = node[ID];
      if (!Number.isSafeInteger(id)) throw this.error(`Invalid $id ${JSON.stringify(id)}`);
      if (this.owners.has(id)) {
        if (this.owners.get(id) !== node) throw this.error(`Duplicate $id ${id}`);
        return this.resolved(id); // already decoded through an earlier out-of-order reference
      }
      this.owners.set(id, node);
    }

    switch (type) {
      case 'Object':
        if (!isObject(payload)) throw this.invalid('Object');
        return this.plain(this.track(id, {}), payload);
      case 'Array':
        if (!Array.isArray(payload)) throw this.invalid('Array');
        return this.items(this.track(id, []), payload);
      case 'undefined':
        return undefined;
      case 'Number':
        if (typeof payload !== 'string' || !hasOwn(SPECIAL_NUMBERS, payload)) throw this.invalid('Number');
        return SPECIAL_NUMBERS[payload];
      case 'BigInt':
        if (typeof payload !== 'string' || !/^-?\d+$/.test(payload)) throw this.invalid('BigInt');
        return BigInt(payload);
    }

    const entry = this.serializer._byName.get(type);
    if (entry !== undefined) return this.instance(entry, payload, id, this.savedVersion(entry, node));

    const builtin = builtins.get(type);
    if (builtin !== undefined) return builtin.decode(this, payload, id);

    if (typeof type !== 'string') throw this.error('Invalid $type');
    throw this.error(`Unknown type "${type}". Register the class before deserializing: register(${type})`);
  }

  // The class version a node was written with. Throws if it can't be brought to the current one.
  savedVersion(entry, node) {
    const version = hasOwn(node, VERSION) ? node[VERSION] : 1;
    if (!isVersion(version)) throw this.error(`Invalid $version ${JSON.stringify(version)}`);
    if (version > entry.version) {
      throw this.error(
        `Data for "${entry.name}" was saved with version ${version}, but only version ${entry.version} is registered`
      );
    }
    if (version < entry.version && entry.migrate === null) {
      throw this.error(
        `Data for "${entry.name}" was saved with version ${version} and the class is now version ` +
          `${entry.version}; pass a migrate function to register()`
      );
    }
    if (version === entry.version) this.checkHash(entry, node);
    return version;
  }

  // Data from an older version is known to differ, so only the current version is checked.
  checkHash(entry, node) {
    if (!this.serializer._detectChanges || !hasOwn(node, HASH)) return;
    if (typeof node[HASH] !== 'string') throw this.error(`Invalid $hash ${JSON.stringify(node[HASH])}`);
    if (node[HASH] === classHash(entry) || this.changed.has(entry)) return;
    this.changed.add(entry);
    this.serializer._onChange({ name: entry.name });
  }

  migrate(entry, data, version) {
    const migrated = entry.migrate(data, version);
    if (migrated instanceof Promise) {
      throw this.error(`migrate for "${entry.name}" must be synchronous, but it returned a Promise`);
    }
    // Hooks may use any kind of data. Otherwise properties are needed, which a Map, say, doesn't have.
    const usable =
      entry.deserialize !== null
        ? migrated !== undefined
        : isObject(migrated) && !HOOK_ONLY_BASES.some((base) => migrated instanceof base);
    if (!usable) throw this.error(`migrate for "${entry.name}" must return the migrated data`);
    return migrated;
  }

  instance(entry, payload, id, version) {
    const outdated = version !== entry.version;
    if (entry.deserialize !== null) {
      if (id !== undefined) this.refs.set(id, PENDING);
      let data = this.child(payload, new Label(`.<${entry.name} data>`));
      if (outdated) data = this.migrate(entry, data, version);
      const value = entry.deserialize(data);
      if (value instanceof Promise) {
        throw this.error(`deserialize for "${entry.name}" must be synchronous, but it returned a Promise`);
      }
      return this.track(id, value);
    }
    if (!isObject(payload)) throw this.invalid(entry.name);
    if (entry.construct !== false) return this.constructed(entry, payload, id, version);
    const target =
      entry.errorBase !== null ? createError(entry.errorBase, entry.cls) : Object.create(entry.cls.prototype);
    this.track(id, target); // before decoding or migrating, so cycles back to it resolve
    if (outdated) return this.assign(target, this.migrate(entry, this.plain({}, payload), version));
    return this.fields(target, payload);
  }

  // Fields passed to the constructor aren't assigned afterwards, so whatever it made of them stands.
  constructed(entry, payload, id, version) {
    const outdated = version !== entry.version;
    if (entry.construct === true) {
      const target = this.track(id, new entry.cls());
      if (outdated) return this.assign(target, this.migrate(entry, this.plain({}, payload), version));
      return this.fields(target, payload);
    }
    const names = entry.construct;
    const skip = new Set(names);
    if (id !== undefined) this.refs.set(id, PENDING);
    if (outdated) {
      // The arguments come from the migrated data, so all of it is needed before constructing.
      const data = this.migrate(entry, this.plain({}, payload), version);
      const args = names.map((k) => (hasOwn(data, k) ? data[k] : undefined));
      return this.assign(this.track(id, new entry.cls(...args)), data, skip);
    }
    const args = names.map((k) => (hasOwn(payload, k) ? this.child(payload[k], k) : undefined));
    const target = this.track(id, new entry.cls(...args));
    return this.fields(target, payload, skip);
  }

  // Like fields(), for values that are already decoded.
  assign(target, values, skip) {
    const isError = target instanceof Error;
    for (const k of Object.keys(values)) {
      if (skip !== undefined && skip.has(k)) continue;
      defineField(target, k, values[k], !(isError && ERROR_FIELDS.includes(k)));
    }
    return target;
  }

  fields(target, payload, skip) {
    if (!isObject(payload)) throw this.invalid(className(Object.getPrototypeOf(target)));
    const isError = target instanceof Error;
    for (const k of Object.keys(payload)) {
      if (skip !== undefined && skip.has(k)) continue;
      const value = this.child(payload[k], k);
      defineField(target, k, value, !(isError && ERROR_FIELDS.includes(k)));
    }
    return target;
  }

  ref(id) {
    if (!Number.isSafeInteger(id)) throw this.error(`Invalid $ref ${JSON.stringify(id)}`);
    if (!this.refs.has(id)) {
      if (this.index === null) this.index = indexIds(this.serializer, this.root);
      const node = this.index.get(id);
      if (node === undefined) throw this.error(`Unresolved reference {"$ref":${id}}`);
      this.value(node);
    }
    return this.resolved(id);
  }

  resolved(id) {
    if (!this.refs.has(id)) throw this.error(`Unresolved reference {"$ref":${id}}`);
    const value = this.refs.get(id);
    if (value === PENDING) {
      throw this.error('Circular reference through a deserialize hook or constructor argument is not supported ' +
          '(when migrating a class that uses construct: [names], this applies to all its properties)');
    }
    return value;
  }

  track(id, value) {
    if (id !== undefined) this.refs.set(id, value);
    return value;
  }

  // Reports a built-in constructor rejecting its input like any other invalid data, with its path.
  construct(type, create) {
    try {
      return create();
    } catch {
      throw this.invalid(type);
    }
  }

  invalid(type) {
    return this.error(`Invalid data for type ${type}`);
  }

  error(message) {
    return new TypeError(`${message} (at ${formatPath(this.path)})`);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Whether registering again with `opts` asks for nothing beyond what `entry` already does.
function sameOptions(entry, opts) {
  if (opts.serialize !== undefined && (opts.serialize !== entry.serialize || opts.deserialize !== entry.deserialize)) {
    return false;
  }
  if (opts.version !== undefined && opts.version !== entry.version) return false;
  if (opts.migrate !== undefined && opts.migrate !== entry.migrate) return false;
  if (opts.construct !== undefined && JSON.stringify(opts.construct) !== JSON.stringify(entry.construct)) return false;
  if (opts.exclude === undefined) return true;
  const current = entry.exclude === null ? new Set() : entry.exclude;
  return new Set(opts.exclude).size === current.size && opts.exclude.every((k) => current.has(k));
}

class Serializer {
  /**
   * @param {{ onUnregistered?: 'throw' | 'plain', construct?: boolean, detectChanges?: boolean,
   *   onChange?: (change: { name: string }) => void }} [options]
   *   onUnregistered: what to do with an instance of a class that isn't registered.
   *   'throw' (default) raises an error; 'plain' stores it as a plain object. Subclasses of
   *   built-ins such as Map always throw, because a plain object would lose their contents.
   *   construct: default for the `construct` option of register(). False unless given.
   *   detectChanges: stores a hash of each class's source, to notice when it has changed.
   *   onChange: called when it has, once per class and load. Logs a warning unless given.
   */
  constructor(options = {}) {
    const onUnregistered = options.onUnregistered === undefined ? 'throw' : options.onUnregistered;
    if (onUnregistered !== 'throw' && onUnregistered !== 'plain') {
      throw new TypeError(`onUnregistered must be 'throw' or 'plain', got ${JSON.stringify(onUnregistered)}`);
    }
    const construct = options.construct === undefined ? false : options.construct;
    if (typeof construct !== 'boolean') throw new TypeError('construct must be true or false');
    this._onUnregistered = onUnregistered;
    this._construct = construct;

    const { detectChanges = false, onChange } = options;
    if (typeof detectChanges !== 'boolean') throw new TypeError('detectChanges must be true or false');
    if (onChange !== undefined && typeof onChange !== 'function') throw new TypeError('onChange must be a function');
    if (onChange !== undefined && !detectChanges) throw new TypeError('onChange needs detectChanges: true');
    this._detectChanges = detectChanges;
    this._onChange = onChange === undefined ? warnChanged : onChange;
    this._byName = new Map(); // name -> entry
    this._byProto = new Map(); // prototype -> entry
  }

  /**
   * Makes a class serializable. Returns the class, so it can wrap a class expression.
   * Registering a class again is a no-op, unless the options conflict, which throws.
   *
   * @param {Function} cls
   * @param {string | { name?: string, exclude?: string[], construct?: boolean | string[],
   *   version?: number, migrate?: Function,
   *   serialize?: Function, deserialize?: Function }} [options]
   *   A string is shorthand for { name }. The name defaults to cls.name, but minifiers
   *   rename classes, so pass an explicit name for anything that ships minified.
   *   construct: whether to call the constructor when restoring. `true` calls it without
   *   arguments; an array of property names passes the values of those properties.
   *   version: a whole number to raise when saved data needs converting (default 1).
   *   migrate: (data, fromVersion) => data, called for data saved with an older version.
   */
  register(cls, options) {
    if (typeof cls !== 'function' || cls.prototype === null || typeof cls.prototype !== 'object') {
      throw new TypeError('register() expects a class');
    }
    const opts = typeof options === 'string' ? { name: options } : options === undefined ? {} : options;
    if (!isObject(opts)) throw new TypeError('register() options must be an object or a name string');

    const name = opts.name === undefined ? cls.name : opts.name;
    if (typeof name !== 'string' || name === '') {
      throw new TypeError('This class has no name; pass one explicitly: register(cls, "MyClass")');
    }
    if (builtinsByProto.has(cls.prototype) || cls === Object || cls === Array) {
      throw new TypeError(`${cls.name} is supported out of the box and doesn't need registering`);
    }
    if (RESERVED_NAMES.has(name)) {
      throw new TypeError(`"${name}" is the name of a built-in type; register the class under another name`);
    }

    const hasSerialize = opts.serialize !== undefined;
    if (hasSerialize !== (opts.deserialize !== undefined)) {
      throw new TypeError(`register(${name}): serialize and deserialize must be given together`);
    }
    if (hasSerialize && (typeof opts.serialize !== 'function' || typeof opts.deserialize !== 'function')) {
      throw new TypeError(`register(${name}): serialize and deserialize must be functions`);
    }
    if (opts.exclude !== undefined && !(Array.isArray(opts.exclude) && opts.exclude.every((k) => typeof k === 'string'))) {
      throw new TypeError(`register(${name}): exclude must be an array of property names`);
    }
    if (opts.version !== undefined && !isVersion(opts.version)) {
      throw new TypeError(`register(${name}): version must be a whole number, 1 or higher`);
    }
    if (opts.migrate !== undefined && typeof opts.migrate !== 'function') {
      throw new TypeError(`register(${name}): migrate must be a function`);
    }
    if (opts.migrate !== undefined && (opts.version === undefined || opts.version === 1)) {
      throw new TypeError(`register(${name}): migrate needs a version of 2 or higher`);
    }
    const isNameList = Array.isArray(opts.construct) && opts.construct.every((k) => typeof k === 'string');
    if (opts.construct !== undefined && typeof opts.construct !== 'boolean' && !isNameList) {
      throw new TypeError(`register(${name}): construct must be true, false or an array of property names`);
    }
    if (hasSerialize && opts.construct !== undefined) {
      throw new TypeError(`register(${name}): construct has no effect with hooks; call the constructor in deserialize`);
    }
    if (!hasSerialize) {
      const base = HOOK_ONLY_BASES.find((b) => cls.prototype instanceof b);
      if (base !== undefined) {
        throw new TypeError(
          `register(${name}): classes extending ${base.name} can't be restored automatically; ` +
            'pass serialize/deserialize hooks'
        );
      }
    }

    const sameName = this._byName.get(name);
    if (sameName !== undefined && sameName.cls !== cls) {
      throw new Error(`A different class is already registered as "${name}"`);
    }
    const sameClass = this._byProto.get(cls.prototype);
    if (sameClass !== undefined && sameClass.name !== name) {
      throw new Error(`Class ${cls.name || name} is already registered as "${sameClass.name}"`);
    }
    if (sameClass !== undefined) {
      // Replacing options silently could, say, drop an `exclude` that keeps a secret out of the JSON.
      if (!sameOptions(sameClass, opts)) {
        throw new Error(`Class ${cls.name || name} is already registered with different options`);
      }
      return cls;
    }

    const errorBase = cls.prototype instanceof Error ? nearestBuiltinError(cls.prototype) : undefined;
    const entry = {
      cls,
      name,
      exclude: opts.exclude === undefined ? null : new Set(opts.exclude),
      serialize: hasSerialize ? opts.serialize : null,
      deserialize: hasSerialize ? opts.deserialize : null,
      construct: opts.construct === undefined ? this._construct : isNameList ? [...opts.construct] : opts.construct,
      version: opts.version === undefined ? 1 : opts.version,
      migrate: opts.migrate === undefined ? null : opts.migrate,
      hash: null, // computed when first needed
      errorBase: errorBase === undefined ? null : errorBase.ctor,
    };
    this._byName.set(name, entry);
    this._byProto.set(cls.prototype, entry);
    return cls;
  }

  /** Whether `cls` has been registered with this serializer. */
  isRegistered(cls) {
    return typeof cls === 'function' && this._byProto.has(cls.prototype);
  }

  /**
   * Converts a value into a JSON string.
   * @param {unknown} value
   * @param {string | number} [space] indentation, as in JSON.stringify
   * @returns {string}
   */
  serialize(value, space) {
    return JSON.stringify(this.encode(value), null, space);
  }

  /**
   * Parses a string produced by serialize() back into the original value.
   * @param {string} text
   */
  deserialize(text) {
    return this.decode(JSON.parse(text));
  }

  /**
   * Like serialize(), but returns the JSON-safe structure instead of a string. Useful when
   * the value is embedded in a larger JSON document or sent through postMessage.
   */
  encode(value) {
    return new Encoder(this).run(value);
  }

  /** Reverses encode(). */
  decode(json) {
    return new Decoder(this, json).run();
  }
}

const defaultSerializer = new Serializer();
const register = defaultSerializer.register.bind(defaultSerializer);
const isRegistered = defaultSerializer.isRegistered.bind(defaultSerializer);
const serialize = defaultSerializer.serialize.bind(defaultSerializer);
const deserialize = defaultSerializer.deserialize.bind(defaultSerializer);
const encode = defaultSerializer.encode.bind(defaultSerializer);
const decode = defaultSerializer.decode.bind(defaultSerializer);

// Keep this a list of plain names: Node only detects named ESM imports in that form.
module.exports = { Serializer, defaultSerializer, register, isRegistered, serialize, deserialize, encode, decode };
