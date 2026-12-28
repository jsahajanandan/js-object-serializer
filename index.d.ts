/** Any class, including abstract ones and those with a private constructor. */
export type Class<T = any> = Function & { prototype: T };

export interface RegisterOptions<T = any, Data = any> {
  /** Name stored in the JSON. Defaults to the class name; set it if your code is minified. */
  name?: string;
  /** Properties to leave out. */
  exclude?: readonly string[];
  /**
   * Whether to call the constructor when restoring. `true` calls it without arguments and then
   * assigns the saved properties. An array of property names passes those properties as the
   * arguments and assigns the rest. Can't be combined with hooks.
   */
  construct?: boolean | readonly string[];
  /** Raise this whole number when saved data needs converting. Defaults to 1. */
  version?: number;
  /**
   * Converts data saved with an older version and returns it. Receives the saved properties, or
   * what `serialize` returned if the class has hooks. Data saved without a version is version 1.
   */
  migrate?: (data: any, fromVersion: number) => unknown;
  /** Returns the data to store for an instance. Must be given together with `deserialize`. */
  serialize?: (instance: T) => Data;
  /** Rebuilds an instance from the data returned by `serialize`. */
  deserialize?: (data: Data) => T;
}

export interface SerializerOptions {
  /** What to do with instances of unregistered classes. Defaults to `'throw'`. */
  onUnregistered?: 'throw' | 'plain';
  /** Default for the `construct` option of `register()`. Defaults to `false`. */
  construct?: boolean;
  /** Store a hash of each class's source, to notice when a class has changed. Defaults to `false`. */
  detectChanges?: boolean;
  /**
   * Called when loading data whose class has changed, once per class and load. Needs
   * `detectChanges`. Logs a warning if not given; throw from it to refuse the data.
   */
  onChange?: (change: { name: string }) => void;
}

export class Serializer {
  constructor(options?: SerializerOptions);
  /** Makes a class serializable and returns it. A string is shorthand for `{ name }`. */
  register<C extends Class, Data = any>(cls: C, options?: string | RegisterOptions<C['prototype'], Data>): C;
  isRegistered(cls: Function): boolean;
  /** Converts a value into a JSON string. */
  serialize(value: unknown, space?: string | number): string;
  /** Restores a value from `serialize()` output. `T` is not checked at runtime. */
  deserialize<T = unknown>(text: string): T;
  /** Like `serialize()`, but returns a JSON-safe structure instead of a string. */
  encode(value: unknown): unknown;
  /** Restores a value from `encode()` output. `T` is not checked at runtime. */
  decode<T = unknown>(json: unknown): T;
}

/** The serializer behind the module-level functions. */
export const defaultSerializer: Serializer;
export const register: Serializer['register'];
export const isRegistered: Serializer['isRegistered'];
export const serialize: Serializer['serialize'];
export const deserialize: Serializer['deserialize'];
export const encode: Serializer['encode'];
export const decode: Serializer['decode'];
