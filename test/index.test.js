'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const lib = require('..');
const { Serializer } = lib;

class Address {
  constructor(city) {
    this.city = city;
  }
}
class User {
  constructor(name, address) {
    this.name = name;
    this.address = address;
  }
  greet() {
    return `Hi, ${this.name}`;
  }
}
class Admin extends User {
  greet() {
    return `${super.greet()} (admin)`;
  }
}

function make(...classes) {
  const s = new Serializer();
  classes.forEach((c) => s.register(c));
  return s;
}
const roundTrip = (value, s = new Serializer()) => s.deserialize(s.serialize(value));

// Recursively reverses object keys, as a store that doesn't preserve key order might.
function reorder(node) {
  if (Array.isArray(node)) return node.map(reorder);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(Object.keys(node).reverse().map((k) => [k, reorder(node[k])]));
}

test('restores nested class instances, methods and inheritance', () => {
  const s = make(Address, User, Admin);
  const out = roundTrip({ list: [new Admin('Ada', new Address('London'))] }, s).list[0];
  assert.equal(Object.getPrototypeOf(out), Admin.prototype);
  assert.ok(out instanceof User);
  assert.ok(out.address instanceof Address);
  assert.equal(out.greet(), 'Hi, Ada (admin)');
  assert.deepEqual(out, new Admin('Ada', new Address('London')));
});

test('does not run the constructor or prototype setters', () => {
  let calls = 0;
  class Temp {
    constructor() {
      calls++;
      this._c = 1;
    }
    get c() {
      return this._c;
    }
    set c(v) {
      calls++;
    }
  }
  const s = make(Temp);
  const out = roundTrip(new Temp(), s);
  assert.equal(calls, 1);
  assert.equal(out.c, 1);
  s.deserialize('{"$type":"Temp","$value":{"c":5}}');
  assert.equal(calls, 1);
});

test('supports constructor functions', () => {
  function Dog(name) {
    this.name = name;
  }
  Dog.prototype.bark = function () {
    return `${this.name}!`;
  };
  assert.equal(roundTrip(new Dog('Rex'), make(Dog)).bark(), 'Rex!');
});

test('plain JSON data is left as plain JSON', () => {
  const value = { a: [1, 'x', true, null], b: { c: 1.5 } };
  assert.equal(new Serializer().serialize(value), JSON.stringify(value));
  assert.equal(new Serializer().serialize(value, 2), JSON.stringify(value, null, 2));
});

test('special primitives', () => {
  for (const v of [undefined, NaN, Infinity, -Infinity, -0, 0, 12345678901234567890n, -5n, null, '']) {
    assert.ok(Object.is(roundTrip(v), v), String(v));
  }
  const out = roundTrip({ a: undefined });
  assert.ok('a' in out);
});

test('built-in objects', () => {
  const values = [
    new Date(0),
    /a\/b/gi,
    new Map([[{ k: 1 }, new Set([1, 'two'])]]),
    new URL('https://example.com/?q=1'),
    new Float64Array([1.5, NaN]),
    new BigInt64Array([-1n]),
    new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4),
    new Uint8Array([7, 8, 9]).buffer,
    Buffer.from('hello'),
  ];
  for (const v of values) {
    const out = roundTrip(v);
    assert.equal(Object.getPrototypeOf(out), Object.getPrototypeOf(v));
    assert.deepEqual(out, v);
  }
  assert.ok(Number.isNaN(roundTrip(new Date(NaN)).getTime()));
  const view = roundTrip(new DataView(new Uint8Array([1, 2]).buffer));
  assert.equal(view.getUint16(0), 258);
});

test('base64 matches Buffer at every padding length', () => {
  for (let n = 0; n < 50; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 73 + n * 31) & 255);
    assert.equal(lib.encode(bytes).$value, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(roundTrip(bytes), bytes);
  }
});

test('errors', () => {
  class HttpError extends TypeError {
    constructor(status) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  }
  const error = new HttpError(404);
  const out = roundTrip(error, make(HttpError));
  assert.ok(out instanceof HttpError && out instanceof TypeError);
  assert.equal(Object.prototype.toString.call(out), '[object Error]');
  assert.equal(out.message, 'HTTP 404');
  assert.equal(out.status, 404);
  assert.equal(out.stack, error.stack);
  assert.deepEqual(Object.keys(out), ['status']);

  assert.equal(Object.getPrototypeOf(roundTrip(error)), TypeError.prototype);

  const agg = roundTrip(new AggregateError([new RangeError('r')], 'many'));
  assert.ok(agg instanceof AggregateError && agg.errors[0] instanceof RangeError);
});

test('shared references and cycles', () => {
  const s = make(User);
  const user = new User('Ada');
  user.self = user;
  user.friends = [user];
  user.friends.push(user.friends);
  user.map = new Map([[user, user]]);
  user.set = new Set([user]);
  const out = roundTrip({ a: user, b: user }, s);
  assert.equal(out.a, out.b);
  assert.equal(out.a.self, out.a);
  assert.equal(out.a.friends[0], out.a);
  assert.equal(out.a.friends[1], out.a.friends);
  assert.equal(out.a.map.get(out.a), out.a);
  assert.ok(out.a.set.has(out.a));

  const plain = {};
  plain.me = plain;
  const p = roundTrip(plain);
  assert.equal(p.me, p);
});

test('references survive key reordering', () => {
  const s = make(User);
  const user = new User('Ada');
  user.self = user;
  const date = new Date(5);
  const out = s.decode(reorder(s.encode({ a: user, d1: date, m: new Map([[user, date]]), b: user, d2: date })));
  assert.equal(out.a, out.b);
  assert.equal(out.a.self, out.a);
  assert.equal(out.d1, out.d2);
  assert.equal(out.m.get(out.a), out.d1);
});

test('data that looks like our tags is not misread', () => {
  const shared = { $type: 'User', $value: {}, $id: 1 };
  const value = { shared, again: shared, ref: { $ref: 1 }, id: { $id: 'x' }, value: { $value: 1 } };
  assert.deepEqual(roundTrip(value, make(User)), value);
  const user = new User('Ada');
  user.$type = 'Date';
  user.$ref = 9;
  assert.deepEqual(roundTrip(user, make(User)), user);
});

test('__proto__ keys do not pollute prototypes', () => {
  const s = make(User);
  const plain = s.deserialize('{"__proto__":{"evil":1}}');
  assert.equal(plain.evil, undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(plain, '__proto__'));
  const user = s.deserialize('{"$type":"User","$value":{"__proto__":{"evil":1}}}');
  assert.equal(Object.getPrototypeOf(user), User.prototype);
  assert.deepEqual(roundTrip(plain), plain);
});

test('exclude', () => {
  const s = new Serializer();
  s.register(User, { exclude: ['onChange'] });
  const user = new User('Ada');
  user.onChange = () => {};
  const out = roundTrip(user, s);
  assert.equal(out.name, 'Ada');
  assert.ok(!('onChange' in out));
});

test('hooks handle private fields and built-in subclasses', () => {
  class Counter {
    #n;
    constructor(n) {
      this.#n = n;
    }
    get n() {
      return this.#n;
    }
  }
  class Stack extends Array {}
  const s = new Serializer();
  s.register(Counter, { serialize: (c) => c.n, deserialize: (n) => new Counter(n) });
  s.register(Stack, { serialize: (x) => [...x], deserialize: (items) => Stack.from(items) });
  const counter = new Counter(3);
  const out = roundTrip([counter, counter, Stack.from([counter])], s);
  assert.equal(out[0].n, 3);
  assert.equal(out[0], out[1]);
  assert.ok(out[2] instanceof Stack);
  assert.equal(out[2][0], out[0]);
});

test('a cycle through a hook is reported', () => {
  const s = new Serializer();
  s.register(User, { serialize: (u) => ({ ...u }), deserialize: (d) => Object.assign(new User(), d) });
  const user = new User('Ada');
  user.self = user;
  assert.throws(() => s.serialize(user), /Circular reference/);
});

test('unregistered classes', () => {
  assert.throws(() => new Serializer().serialize({ u: [new User('Ada')] }), /unregistered class User.*\$\.u\[0\]/);
  // Registering a parent doesn't cover its subclasses.
  assert.throws(() => make(User).serialize(new Admin('Ada')), /unregistered class Admin/);
  const lax = new Serializer({ onUnregistered: 'plain' });
  assert.deepEqual(roundTrip(new Address('Paris'), lax), { city: 'Paris' });
  assert.throws(() => lax.serialize(new (class Cache extends Map {})([[1, 2]])), /unregistered class Cache/);
  assert.throws(() => new Serializer().deserialize('{"$type":"User","$value":{}}'), /Unknown type "User"/);
});

test('functions and symbols are rejected', () => {
  assert.throws(() => lib.serialize({ f() {} }), /function.*\$\.f/);
  assert.throws(() => lib.serialize(Symbol('x')), /symbol/);
});

test('invalid input is rejected', () => {
  const s = make(User);
  for (const node of [
    { $ref: 1 },
    { $ref: 'x' },
    { $type: 5 },
    { $type: 'User' },
    { $type: 'User', $value: [] },
    { $type: 'Map', $value: [[1]] },
    { $type: 'Uint8Array', $value: '!!!!' },
    { $type: 'Float64Array', $value: 'AAAA' },
    { $type: 'BigInt', $value: 'abc' },
    { $type: 'Number', $value: 'toString' },
    { $type: 'Date', $value: 'garbage' },
    { $type: 'RegExp', $value: { source: '(', flags: '' } },
    { $type: 'URL', $value: 'nope' },
    { $type: 'Object', $id: 'x', $value: {} },
    [
      { $type: 'Object', $id: 1, $value: {} },
      { $type: 'Object', $id: 1, $value: {} },
    ],
  ]) {
    assert.throws(() => s.decode(node), TypeError, JSON.stringify(node));
  }
});

test('register validation', () => {
  const s = make(User);
  s.register(User); // repeating it is harmless
  assert.ok(s.isRegistered(User));
  assert.ok(!s.isRegistered(Admin));
  assert.throws(() => s.register(class User {}), /already registered/);
  assert.throws(() => s.register(User, 'Other'), /already registered/);
  assert.throws(() => s.register(User, { exclude: ['name'] }), /different options/);
  assert.throws(() => s.register(class extends Map {}, 'MyMap'), /hooks/);
  assert.throws(() => s.register(Address, 'Date'), /built-in/);
  assert.throws(() => s.register(Date), /out of the box/);
  assert.throws(() => s.register(() => {}), /expects a class/);
  assert.throws(() => s.register(Address, { serialize() {} }), /together/);
});

test('module-level functions share the default serializer', () => {
  lib.register(Address, 'app.Address');
  const text = lib.serialize(new Address('Oslo'));
  assert.equal(text, '{"$type":"app.Address","$value":{"city":"Oslo"}}');
  assert.ok(lib.deserialize(text) instanceof Address);
  assert.ok(lib.defaultSerializer.isRegistered(Address));
});

test('registering again keeps the original options', () => {
  const s = new Serializer();
  const serialize = (a) => a.city;
  const deserialize = (city) => new Address(city);
  s.register(User, { exclude: ['password'] });
  s.register(User);
  s.register(User, 'User');
  s.register(User, { exclude: ['password'] });
  s.register(Address, { serialize, deserialize });
  s.register(Address, { serialize, deserialize });
  assert.throws(() => s.register(User, { exclude: [] }), /different options/);
  assert.throws(() => s.register(Address, { serialize, deserialize: () => null }), /different options/);
  const user = new User('Ada', new Address('Rome'));
  user.password = 'hunter2';
  assert.ok(!s.serialize(user).includes('hunter2'));
  assert.equal(roundTrip(user, s).address.city, 'Rome');
});

test('invalid data errors say where the problem is', () => {
  const s = new Serializer();
  assert.throws(() => s.decode({ a: [{ $type: 'RegExp', $value: { source: '(', flags: '' } }] }), {
    name: 'TypeError',
    message: 'Invalid data for type RegExp (at $.a[0])',
  });
  assert.throws(() => s.decode({ 'a b': { $type: 'Nope' } }), /at \$\["a b"\]/);
});

test('built-ins without a JSON form are rejected in both modes', () => {
  for (const s of [new Serializer(), new Serializer({ onUnregistered: 'plain' })]) {
    for (const value of [Promise.resolve(), new WeakMap(), new WeakSet(), Object('x'), Object(1)]) {
      assert.throws(() => s.serialize(value), /^TypeError: Cannot serialize a \w+ object/);
    }
  }
});

test('serializers are isolated and validate their options', () => {
  const a = make(User);
  assert.throws(() => new Serializer().deserialize(a.serialize(new User('Ada'))), /Unknown type/);
  assert.throws(() => new Serializer({ onUnregistered: 'ignore' }), /onUnregistered/);
});

test('neither encode nor decode modifies its input', () => {
  const s = make(User);
  const user = Object.freeze(new User('Ada', Object.freeze(['x'])));
  const encoded = s.encode({ user, again: user });
  const before = JSON.stringify(encoded);
  s.decode(encoded);
  assert.equal(JSON.stringify(encoded), before);
});

test('too deep nesting fails with a catchable error', () => {
  const depth = 100000;
  assert.throws(() => new Serializer().deserialize('['.repeat(depth) + ']'.repeat(depth)), RangeError);
});

test('stored format stays readable', () => {
  // Written by 1.0.0. If this breaks, existing saved data can no longer be loaded.
  const text =
    '{"u":{"$type":"User","$id":1,"$value":{"name":"Ada","self":{"$ref":1}}},' +
    '"m":{"$type":"Map","$value":[["k",{"$type":"Date","$value":"1970-01-01T00:00:00.000Z"}]]},' +
    '"l":{"$type":"Array","$id":2,"$value":[{"$ref":2},{"$type":"BigInt","$value":"7"}]},' +
    '"b":{"$type":"Uint8Array","$value":"AQI="},"n":{"$type":"Number","$value":"NaN"},"z":{"$type":"undefined"}}';
  const s = make(User);
  const out = s.deserialize(text);
  assert.ok(out.u instanceof User && out.u.self === out.u);
  assert.equal(out.m.get('k').getTime(), 0);
  assert.equal(out.l[0], out.l);
  assert.equal(out.l[1], 7n);
  assert.deepEqual(out.b, new Uint8Array([1, 2]));
  assert.equal(s.serialize(out), text);
});

test('construct: true calls the constructor without arguments', () => {
  class Settings {
    #ready = true;
    constructor() {
      this.theme = 'light';
      this.size = 10;
    }
    get ready() {
      return this.#ready;
    }
  }
  const s = new Serializer();
  s.register(Settings, { construct: true });
  const out = s.deserialize('{"$type":"Settings","$id":1,"$value":{"theme":"dark","self":{"$ref":1}}}');
  assert.equal(out.theme, 'dark');
  assert.equal(out.size, 10);
  assert.equal(out.ready, true);
  assert.equal(out.self, out);
});

test('construct: [names] passes saved properties to the constructor', () => {
  class Account {
    constructor(email, role = 'guest') {
      if (!email.includes('@')) throw new RangeError('Invalid email');
      this.email = email.toLowerCase();
      this.role = role;
      this.logins = 0;
    }
  }
  const s = new Serializer();
  s.register(Account, { construct: ['email', 'role'] });
  const account = new Account('ada@x.io', 'admin');
  account.logins = 3;
  assert.deepEqual(roundTrip(account, s), account);

  const load = (props) => s.decode({ $type: 'Account', $value: props });
  // What the constructor made of its arguments isn't overwritten.
  assert.equal(load({ email: 'ADA@X.IO' }).email, 'ada@x.io');
  assert.equal(load({ email: 'a@b' }).role, 'guest');
  assert.throws(() => load({ email: 'nope' }), { name: 'RangeError', message: 'Invalid email' });
  assert.throws(() => load([]), /Invalid data for type Account/);
});

test('construct: [names] with frozen instances, errors and references', () => {
  class Point {
    constructor(x, y) {
      this.x = x;
      this.y = y;
      Object.freeze(this);
    }
  }
  class HttpError extends Error {
    constructor(status) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  }
  const s = make();
  s.register(Point, { construct: ['x', 'y'] });
  s.register(HttpError, { construct: ['status'] });
  s.register(User, { construct: ['name'] });
  assert.ok(Object.isFrozen(roundTrip(new Point(1, 2), s)));
  const error = new HttpError(500);
  const restored = roundTrip(error, s);
  assert.equal(restored.message, 'HTTP 500');
  assert.equal(restored.stack, error.stack);

  // A cycle through an ordinary property works, one through an argument can't.
  const user = new User('Ada');
  user.address = user;
  const out = roundTrip(user, s);
  assert.equal(out.address, out);
  const shared = { a: 1 };
  const both = s.decode(reorder(s.encode(new User(shared, shared))));
  assert.equal(both.name, both.address);
  user.name = [user];
  assert.throws(() => roundTrip(user, s), /Circular reference.*constructor argument/);
});

test('construct defaults and validation', () => {
  let calls = 0;
  class A {
    constructor() {
      calls++;
    }
  }
  class B extends A {}
  const s = new Serializer({ construct: true });
  s.register(A);
  s.register(B, { construct: false });
  s.decode([{ $type: 'A', $value: {} }, { $type: 'B', $value: {} }]);
  assert.equal(calls, 1);
  s.register(A, { construct: true });
  assert.throws(() => s.register(A, { construct: ['x'] }), /different options/);
  assert.throws(() => s.register(User, { construct: 'name' }), /construct must be/);
  assert.throws(() => s.register(User, { construct: true, serialize() {}, deserialize() {} }), /no effect with hooks/);
  assert.throws(() => new Serializer({ construct: ['x'] }), /construct must be/);
});

test('version is stored, and left out when it is 1', () => {
  const s = new Serializer();
  s.register(Address, { version: 1 });
  s.register(User, { version: 2 });
  assert.equal(s.serialize(new Address('Rome')), '{"$type":"Address","$value":{"city":"Rome"}}');
  const user = new User('Ada');
  user.address = user;
  const text = s.serialize(user);
  assert.equal(text, '{"$type":"User","$version":2,"$id":1,"$value":{"name":"Ada","address":{"$ref":1}}}');
  assert.equal(s.serialize(s.deserialize(text)), text);
});

test('migrate converts old data and leaves current data alone', () => {
  const calls = [];
  const s = new Serializer();
  s.register(User, {
    version: 3,
    migrate(data, from) {
      calls.push(from);
      if (from < 2) data = { name: data.fullName, since: data.since, address: data.address };
      if (from < 3) data.active = true;
      return data;
    },
  });
  const since = { $type: 'Date', $value: '2020-01-01T00:00:00.000Z' };
  const [v1, v2, v3] = s.decode([
    { $type: 'User', $id: 1, $value: { fullName: 'Ada', since, address: { $ref: 1 } } },
    { $type: 'User', $version: 2, $value: { name: 'Bob' } },
    { $type: 'User', $version: 3, $value: { name: 'Cy' } },
  ]);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(v1.greet(), 'Hi, Ada');
  assert.ok(v1.since instanceof Date);
  assert.equal(v1.address, v1);
  assert.ok(v1.active && !('fullName' in v1));
  assert.ok(v2 instanceof User && v2.active);
  assert.ok(!('active' in v3));
});

test('migrate runs before constructors and hooks, and works for errors', () => {
  const migrate = (data) => ({ ...data, name: data.old });
  const old = { $type: 'User', $value: { old: 'Ada' } };
  const load = (options) => {
    const s = new Serializer();
    s.register(User, { version: 2, migrate, ...options });
    return s.decode(old);
  };
  assert.equal(load({ construct: ['name'] }).name, 'Ada');
  assert.equal(load({ construct: true }).name, 'Ada');
  assert.ok('address' in load({ construct: true }));
  assert.equal(load({ serialize: (u) => ({ ...u }), deserialize: (d) => new User(d.name) }).name, 'Ada');

  class AppError extends Error {}
  const s = new Serializer();
  s.register(AppError, { version: 2, migrate: (data) => ({ ...data, code: 1 }) });
  const error = s.decode({ $type: 'AppError', $value: { message: 'm', stack: 'st' } });
  assert.equal(error.message, 'm');
  assert.deepEqual(Object.keys(error), ['code']);
});

test('migrate results that would lose data are rejected', () => {
  const load = (migrate) => () => {
    const s = new Serializer();
    s.register(User, { version: 2, migrate });
    return s.decode({ $type: 'User', $value: {} });
  };
  assert.throws(load(async (data) => data), /must be synchronous/);
  for (const result of [new Map([['name', 'Ada']]), [], null, 'x']) {
    assert.throws(load(() => result), /must return the migrated data/);
  }
});

test('cycles in outdated objects', () => {
  const load = (construct) => {
    const s = new Serializer();
    s.register(User, { version: 2, migrate: (data) => data, construct });
    return s.decode({ $type: 'User', $id: 1, $value: { name: 'Ada', address: { $ref: 1 } } });
  };
  for (const construct of [false, true]) {
    const user = load(construct);
    assert.equal(user.address, user);
  }
  assert.throws(() => load(['name']), /when migrating a class that uses construct/);
});

test('version problems are reported', () => {
  const s = new Serializer();
  s.register(User, { version: 2 });
  s.register(Address, { version: 2, migrate() {} });
  const load = (type, version) => () => s.decode([{ $type: type, $version: version, $value: {} }]);
  assert.throws(load('User', 1), /version 1 and the class is now version 2.*\$\[0\]/);
  assert.throws(load('User', 3), /saved with version 3, but only version 2/);
  assert.throws(load('User', '2'), /Invalid \$version/);
  assert.throws(load('Address', 1), /must return the migrated data/);
  assert.throws(() => s.register(User, { version: 3 }), /different options/);
  assert.throws(() => s.register(Admin, { version: 0 }), /whole number/);
  assert.throws(() => s.register(Admin, { version: 2, migrate: 'x' }), /must be a function/);
  assert.throws(() => s.register(Admin, { migrate: (d) => d }), /needs a version/);
});

// Two versions of the "same" class, as before and after a deploy.
function saveThenLoad(Before, After, options = {}, registerOptions = {}) {
  const changes = [];
  const before = new Serializer({ detectChanges: true });
  const after = new Serializer({ detectChanges: true, onChange: (c) => changes.push(c.name), ...options });
  before.register(Before, 'Thing');
  after.register(After, { name: 'Thing', ...registerOptions });
  const out = after.deserialize(before.serialize([new Before(), new Before()]));
  assert.ok(out.every((x) => x instanceof After));
  return changes;
}

test('detectChanges reports a changed class once per load', () => {
  const make = (body, Base = Object) => new Function('Base', `return class Thing extends Base { ${body} }`)(Base);
  assert.deepEqual(saveThenLoad(make('a() {}'), make('a() {}')), []);
  assert.deepEqual(saveThenLoad(make('a() {\r\n}'), make('a() {\n}')), []);
  assert.deepEqual(saveThenLoad(make('a() {}'), make('b() {}')), ['Thing']);
  // A change in a parent class counts too.
  assert.deepEqual(saveThenLoad(make('', make('a() {}')), make('', make('b() {}'))), ['Thing']);
  // A raised version already says that the class changed.
  const migrate = (data) => data;
  assert.deepEqual(saveThenLoad(make('a() {}'), make('b() {}'), {}, { version: 2, migrate }), []);
});

test('detectChanges sees the methods of constructor functions', () => {
  const make = (result) => {
    function Thing() {}
    Thing.prototype.get = new Function(`return ${result}`);
    return Thing;
  };
  assert.deepEqual(saveThenLoad(make(1), make(1)), []);
  assert.deepEqual(saveThenLoad(make(1), make(2)), ['Thing']);
});

test('detectChanges sees parents whose prototype was replaced', () => {
  const make = (result) => {
    function Parent() {}
    Parent.prototype = { get: new Function(`return ${result}`) };
    function Thing() {}
    Thing.prototype = Object.create(Parent.prototype, { constructor: { value: Thing } });
    return Thing;
  };
  assert.deepEqual(saveThenLoad(make(1), make(1)), []);
  assert.deepEqual(saveThenLoad(make(1), make(2)), ['Thing']);
});

test('subclasses whose contents would be lost need hooks', () => {
  for (const Base of [Number, String, Boolean, SharedArrayBuffer]) {
    class Sub extends Base {}
    assert.throws(() => new Serializer().register(Sub), /hooks/);
    assert.throws(() => new Serializer({ onUnregistered: 'plain' }).serialize(new Sub(1)), /unregistered class Sub/);
  }
});

test('async hooks are rejected', () => {
  const s = new Serializer();
  s.register(User, { serialize: async () => 1, deserialize: () => new User() });
  s.register(Address, { serialize: () => 1, deserialize: async () => new Address() });
  assert.throws(() => s.serialize(new User()), /Cannot serialize a Promise/);
  assert.throws(() => s.deserialize(s.serialize(new Address())), /must be synchronous/);
});

test('detectChanges is opt-in and can refuse data', () => {
  assert.ok(!make(User).serialize(new User('Ada')).includes('$hash'));
  const refuse = () => {
    throw new Error('refused');
  };
  const s = new Serializer({ detectChanges: true, onChange: refuse });
  s.register(User);
  const user = new User('Ada');
  user.address = user;
  const text = s.serialize(user);
  assert.match(text, /^\{"\$type":"User","\$hash":"[0-9a-f]{8}","\$id":1,"\$value"/);
  assert.equal(s.deserialize(text).name, 'Ada');
  assert.ok(make(User).deserialize(text) instanceof User);
  assert.ok(s.decode({ $type: 'User', $value: {} }) instanceof User);
  assert.throws(() => s.decode({ $type: 'User', $hash: 'other', $value: {} }), /refused/);
  assert.throws(() => s.decode({ $type: 'User', $hash: 5, $value: {} }), /Invalid \$hash/);

  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    const quiet = new Serializer({ detectChanges: true });
    quiet.register(User);
    quiet.decode({ $type: 'User', $hash: 'other', $value: {} });
  } finally {
    console.warn = original;
  }
  assert.match(warnings.join(), /class "User" has changed/);

  assert.throws(() => new Serializer({ onChange() {} }), /needs detectChanges/);
  assert.throws(() => new Serializer({ detectChanges: 1 }), /true or false/);
  assert.throws(() => new Serializer({ detectChanges: true, onChange: 1 }), /must be a function/);
});

test('hooks can call the same serializer', () => {
  const s = make(User);
  s.register(Address, {
    serialize: (a) => s.serialize(a.city),
    deserialize: (text) => new Address(s.deserialize(text)),
  });
  const shared = { a: 1 };
  const out = roundTrip([shared, new Address(new User(shared)), shared], s);
  assert.equal(out[0], out[2]);
  assert.ok(out[1].city instanceof User);
});

test('a failed call does not affect later ones', () => {
  const s = make(User);
  const user = new User('Ada');
  const clean = s.serialize(user);
  assert.throws(() => s.serialize([user, user, () => {}]));
  assert.throws(() => s.deserialize(`[${clean},{"$ref":1}]`));
  assert.equal(s.serialize(user), clean);
  assert.equal(s.deserialize(clean).name, 'Ada');
});

test('arrays that shrink while being serialized', () => {
  const list = [];
  const first = {
    get x() {
      list.length = 1;
      return 1;
    },
  };
  list.push(first, 2, 3);
  assert.deepEqual(roundTrip(list), [{ x: 1 }]);
});

test('shared memory is copied', () => {
  const view = new Uint8Array(new SharedArrayBuffer(2));
  view[0] = 7;
  const out = roundTrip(view);
  assert.equal(out[0], 7);
  assert.ok(out.buffer instanceof ArrayBuffer);
  assert.throws(() => lib.serialize(view.buffer), /Cannot serialize a SharedArrayBuffer/);
});

test('several worker threads at once', async () => {
  const code = `
    const { parentPort, workerData } = require('worker_threads');
    const { Serializer } = require(workerData.lib);
    const s = new Serializer({ detectChanges: true, onChange() { throw new Error('hash differs'); } });
    s.register(eval(workerData.source));
    parentPort.on('message', (json) => {
      const user = s.decode(json);
      user.name += '!';
      parentPort.postMessage(s.encode(user));
    });`;
  const s = new Serializer({ detectChanges: true });
  s.register(User);
  const workerData = { lib: require.resolve('..'), source: `(${User})` };
  await Promise.all(
    Array.from({ length: 4 }, async (_, w) => {
      const worker = new Worker(code, { eval: true, workerData });
      try {
        for (let i = 0; i < 25; i++) {
          const user = new User(`${w}-${i}`);
          user.address = user;
          const reply = once(worker, 'message');
          worker.postMessage(s.encode(user));
          const out = s.decode((await reply)[0]);
          assert.equal(out.greet(), `Hi, ${w}-${i}!`);
          assert.equal(out.address, out);
        }
      } finally {
        await worker.terminate();
      }
    })
  );
});

// Random object graphs with shared references and cycles. Seeded, so failures are reproducible.
function randomGraph(seed) {
  let state = seed;
  const random = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
  const factories = [
    () => ({}),
    () => [],
    () => new Map(),
    () => new Set(),
    () => new User('u'),
    () => new Error('e'),
    () => new Date(random(1e6)),
  ];
  const nodes = Array.from({ length: 2 + random(8) }, () => factories[random(factories.length)]());
  const scalars = [1, -0, NaN, 'text', '', null, undefined, true, 9n];
  const keys = ['a', '$type', '$ref', '$id', '$value', '__proto__', 'x y', '0'];
  const pick = () => (random(3) === 0 ? scalars[random(scalars.length)] : nodes[random(nodes.length)]);
  for (const node of nodes) {
    for (let i = random(4); i > 0; i--) {
      const value = pick();
      if (Array.isArray(node)) node.push(value);
      else if (node instanceof Map) node.set(pick(), value);
      else if (node instanceof Set) node.add(value);
      else if (!(node instanceof Date)) {
        const key = keys[random(keys.length)];
        Object.defineProperty(node, key, { value, writable: true, enumerable: true, configurable: true });
      }
    }
  }
  return nodes;
}

// Checks that two graphs have the same types, values and sharing, ignoring object key order.
function assertSameGraph(a, b, seed) {
  const pairs = new Map();
  const reverse = new Map();
  const visit = (x, y) => {
    if (x === null || typeof x !== 'object') {
      assert.ok(Object.is(x, y), `seed ${seed}`);
      return;
    }
    if (pairs.has(x) || reverse.has(y)) {
      assert.ok(pairs.get(x) === y && reverse.get(y) === x, `seed ${seed}: sharing differs`);
      return;
    }
    pairs.set(x, y);
    reverse.set(y, x);
    assert.equal(Object.getPrototypeOf(y), Object.getPrototypeOf(x), `seed ${seed}`);
    if (x instanceof Date) visit(x.getTime(), y.getTime());
    if (x instanceof Map || x instanceof Set) visit([...x].flat(), [...y].flat());
    const keys = Object.getOwnPropertyNames(x).sort();
    assert.deepEqual(Object.getOwnPropertyNames(y).sort(), keys, `seed ${seed}`);
    for (const k of keys) visit(x[k], y[k]);
  };
  visit(a, b);
}

test('random graphs round-trip, even with reordered keys', () => {
  const s = make(User);
  for (let seed = 1; seed <= 3000; seed++) {
    const graph = randomGraph(seed);
    const encoded = s.encode(graph);
    assertSameGraph(graph, s.deserialize(JSON.stringify(encoded)), seed);
    assertSameGraph(graph, s.decode(reorder(encoded)), seed);
  }
});
