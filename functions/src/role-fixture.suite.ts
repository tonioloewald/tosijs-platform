/**
 * A role document for a test, naming the person of the sign-in it is for
 * (D34, #5032), as an accepted invitation or a claim leaves it. In a
 * `*.suite.ts` file so the deployed build excludes it.
 */
import type { Store } from './collections/store'
import { ensurePerson } from './persons'

/** Give `uid`'s person (made if it has none) `roles`, in `role/<id>`. Returns the person. */
export async function grantRole(
  store: Pick<Store, 'set' | 'transaction'>,
  id: string,
  uid: string,
  roles: string[],
  more: Record<string, unknown> = {}
): Promise<string> {
  const person = await ensurePerson(store, uid)
  const at = new Date().toJSON()
  await store.set(`role/${id}`, { name: id, roles, persons: [person], accepted: at, contacts: [], _created: at, ...more })
  return person
}
