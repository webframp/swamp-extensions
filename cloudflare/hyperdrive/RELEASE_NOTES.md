## 2026.12.14.1

**Changed:** A configuration's `origin` argument, which holds the database
password, is now marked sensitive as a whole on create, update and patch: pass
it with a `vault.get` expression. Swamp redacts the entire `origin` value.
Before, only the README mentioned the password and the argument was recorded as
given.

Nothing else changed in behavior. The response schema now declares `integration`
as an open object, which does not change what is stored.
