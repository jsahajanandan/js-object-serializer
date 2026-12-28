import test from 'node:test';
import assert from 'node:assert/strict';
import lib, * as named from 'js-object-serializer';
import { register, serialize, deserialize } from 'js-object-serializer';

test('every export is available as a named ESM import', () => {
  for (const name of Object.keys(lib)) assert.equal(named[name], lib[name], name);
  class Point {}
  register(Point);
  assert.ok(deserialize(serialize(new Point())) instanceof Point);
});
