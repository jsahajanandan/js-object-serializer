# js-object-serializer

Serialize and unserialize objects when classes are involved.

`JSON.parse(JSON.stringify(user))` gives you a plain object: the class, its methods and `instanceof` are gone. This library gives you back an instance of the right class.

```js
const { register, serialize, deserialize } = require('js-object-serializer');

class User {
  constructor(name) {
    this.name = name;
    this.createdAt = new Date();
  }
  greet() {
    return `Hi, I'm ${this.name}`;
  }
}

register(User);

const json = serialize(new User('Ada'));
// {"$type":"User","$value":{"name":"Ada","createdAt":{"$type":"Date","$value":"2025-01-01T00:00:00.000Z"}}}

const user = deserialize(json);
user instanceof User; // true
user.greet();         // "Hi, I'm Ada"
```

No runtime dependencies. Requires Node 16.17 or later. Works with `require` and `import`, and includes TypeScript types.

```js
import { register, serialize, deserialize } from 'js-object-serializer';
```

## How it works

The code of a prototype isn't written to the JSON. Each instance is stored with its class name, and `deserialize` looks that name up among the registered classes and reattaches the prototype. This means:

- The program that deserializes must `register` the same classes, under the same names.
- Constructors are not run when an object is restored, unless you [turn that on](#running-the-constructor). Setters are never run on saved properties.
- The JSON never contains code to execute, and only classes you registered can be created.

## What is supported

- Class instances, including inheritance and nesting. Register every class you serialize; registering a parent does not cover its subclasses.
- `Date`, `RegExp`, `Map`, `Set`, `URL`, `ArrayBuffer`, `DataView`, typed arrays and `Buffer`
- `Error` and its built-in subclasses, including `message`, `stack` and `cause`
- `undefined`, `NaN`, `Infinity`, `-0` and `BigInt`
- Shared references and circular references

Data that is already plain JSON serializes to the same output as `JSON.stringify`.

## API

### `register(cls, options?)`

Makes a class serializable and returns it. `options` is a name, or an object with:

| Option | Meaning |
| --- | --- |
| `name` | Name stored in the JSON. Defaults to `cls.name`. Set it explicitly if your code is minified, since minifiers rename classes. |
| `exclude` | Array of property names to leave out. |
| `construct` | Whether to run the constructor when restoring: `false` (default), `true`, or an array of property names. See [below](#running-the-constructor). |
| `version`, `migrate` | Convert data saved by older versions of the class. See [below](#changing-your-classes). |
| `serialize`, `deserialize` | Custom hooks, see below. Must be given together. |

```js
register(User, 'app.User');
register(Session, { exclude: ['socket'] });
```

Registering a class again changes nothing. If the options conflict with the first registration, it throws.

### `serialize(value, space?)` and `deserialize(text)`

Convert to and from a JSON string. `space` is the indentation, as in `JSON.stringify`.

In TypeScript, `deserialize<User>(text)` sets the return type. It is not checked at runtime.

### `encode(value)` and `decode(json)`

The same, but with a JSON-safe structure instead of a string. Useful for embedding the result in a larger JSON document.

### `isRegistered(cls)`

Whether a class has been registered.

### `new Serializer(options?)`

The functions above share one default registry. Create a `Serializer` for a separate one; it has the same methods.

```js
const { Serializer } = require('js-object-serializer');

const serializer = new Serializer({ onUnregistered: 'plain' });
```

`onUnregistered` decides what happens to instances of unregistered classes: `'throw'` (the default) raises an error, and `'plain'` stores them as plain objects. Subclasses of built-ins such as `Map` always throw, because their contents would be lost.

`construct: true` turns on the constructor for every class registered with that serializer, unless its own options say otherwise.

## Running the constructor

By default an object is restored exactly as it was saved, without running its constructor. Use `construct` to change that:

```js
class Account {
  constructor(email) {
    if (!email.includes('@')) throw new Error('Invalid email');
    this.email = email;
    this.loginCount = 0;
  }
}

// Calls new Account(savedEmail), then assigns the other saved properties (loginCount)
register(Account, { construct: ['email'] });
```

| `construct` | When restoring |
| --- | --- |
| `false` | The constructor doesn't run. |
| `true` | Calls `new Account()` without arguments, then assigns all saved properties. Good for filling in defaults; the constructor must work without arguments. |
| `['email', ...]` | Passes the named properties as arguments, in that order, then assigns the remaining ones. Good for validation. |

With a list of names:

- The named properties are not assigned afterwards, so the constructor decides what to do with them. If it changes a value, as in hashing a password, it will change the saved value again.
- A property missing from the JSON is passed as `undefined`, so default parameters apply.
- A circular reference that passes through one of the arguments raises an error.

Errors thrown by the constructor are passed through unchanged. `construct` can't be combined with custom hooks, which can call the constructor themselves.

## Custom hooks

Private `#fields` can't be read from outside a class, so their values are **silently left out**, even with `construct`. Classes that have them need hooks, as do classes that extend `Array`, `Map`, `Set`, `Date` and similar built-ins.

`serialize` returns any supported value, and `deserialize` receives it back:

```js
class Counter {
  #count;
  constructor(count) {
    this.#count = count;
  }
  get count() {
    return this.#count;
  }
}

register(Counter, {
  serialize: (counter) => counter.count,
  deserialize: (count) => new Counter(count),
});
```

An instance that uses hooks can't contain a circular reference to itself; this raises an error.

## Errors

Unsupported values and malformed data throw a `TypeError` that says where the problem is:

```
Cannot serialize an instance of unregistered class User. Register it first: register(User) (at $.users[0])
```

Text that isn't valid JSON throws a `SyntaxError`, as `JSON.parse` does. Errors thrown by your own hooks and constructors are passed through unchanged.

## Untrusted input

Deserializing never runs code from the JSON, can't create classes you haven't registered, and is safe against `__proto__` keys. Some care is still needed:

- By default constructors don't run, so their validation doesn't either. List the properties to check in `construct` to run it. Properties that aren't listed are still assigned unchecked, and the JSON can add any others, so validate the result before relying on it.
- The JSON can contain any regular expression, including ones that are very slow to match. Don't run restored `RegExp` objects from untrusted sources.
- Limit the input size. Very deep nesting throws a `RangeError`, which you can catch.
- Serialized errors include their `stack`, which reveals file paths. Remove it before sending errors to clients.

## Changing your classes

Saved JSON outlives the code that wrote it. When a change to a class means old data no longer fits, raise its `version` and convert old data in `migrate`:

```js
// Version 1 had a single `name`. Version 2 split it. Version 3 added `active`.
class Person {
  constructor(first, last) {
    this.first = first;
    this.last = last;
    this.active = true;
  }
}

register(Person, {
  version: 3,
  migrate(data, fromVersion) {
    if (fromVersion < 2) {
      const [first, last] = data.name.split(' ');
      data = { first, last };
    }
    if (fromVersion < 3) data.active = true;
    return data;
  },
});
```

- The version is stored with each instance as `$version`. Data without one counts as version 1, so you can start using versions later, when you first need them.
- `migrate` runs once per outdated instance, before the constructor or `deserialize` hook. It receives the saved properties, already restored (a `Date` is a `Date`), or whatever your `serialize` hook returned. It must return the new data.
- Old data without a `migrate` function throws, and so does data from a newer version than the one registered.
- Changes to a class are not detected automatically: you have to raise the version. Changing only methods doesn't need a new version.
- With `construct: [names]`, an outdated object that refers back to itself can't be restored and throws, because `migrate` needs all the data before the constructor runs.
- `migrate` must be synchronous.
- In circular structures, objects that `migrate` reaches through `data` may not be fully restored yet.

If you rename a class, keep its stored name: `register(NewName, 'OldName')`.

## Limitations

- Functions and symbols raise an error. Use `exclude` or hooks for properties that hold them.
- Symbol keys, and non-enumerable properties other than the standard `Error` ones, are left out.
- Getters and setters defined directly on an object are stored as their current value.
- Holes in sparse arrays become `undefined`, and objects with a `null` prototype become ordinary objects.
- Unregistered `Error` subclasses are restored as their nearest built-in error type.
- `Object.freeze` state and a `RegExp`'s `lastIndex` are not kept.
- Objects from another realm, such as an iframe or `vm` context, are treated as unregistered classes.
- Very deep nesting (somewhere above 1,000 levels, such as a long linked list) throws a `RangeError`.

## Development

```sh
npm install
npm test
npm run typecheck
```

## License

[MIT](LICENSE)
