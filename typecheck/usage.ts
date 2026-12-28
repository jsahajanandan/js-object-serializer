// Never run; compiled by `npm run typecheck` to check index.d.ts.
import { Serializer, register, serialize, deserialize } from 'js-object-serializer';

class User {
  constructor(public name: string) {}
}
abstract class Shape {}
class Single {
  private constructor() {}
}

const Same: typeof User = register(User);
register(User, 'app.User');
register(Shape);
register(Single);
register(User, { exclude: ['name'] });
register(User, { construct: true });
register(User, { version: 2, migrate: (data, from) => (from < 2 ? { name: data.fullName } : data) });
register(User, { construct: ['name'] });
new Serializer({ construct: true });
new Serializer({ detectChanges: true, onChange: ({ name }) => name.toUpperCase() });
register(User, { serialize: (u) => u.name.length, deserialize: (n) => new User(n.toFixed()) });

const text: string = serialize(new Same('Ada'), 2);
const user = deserialize<User>(text);
user.name.toUpperCase();

// @ts-expect-error the result is unknown unless a type is given
deserialize(text).name;
// @ts-expect-error not a valid mode
new Serializer({ onUnregistered: 'ignore' });
// @ts-expect-error deserialize must return an instance
register(User, { serialize: (u) => u.name, deserialize: (n) => 5 });
