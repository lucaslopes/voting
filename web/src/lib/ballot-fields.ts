/** Older budget ballots only have leaves. Ranked ballots also have every group remainder. */
export function ballotFieldsMatch(
  fields: Record<string, unknown>,
  required: ReadonlySet<string>,
  remainders: ReadonlySet<string>,
): boolean {
  const count = Object.keys(fields).length
  if (count !== required.size && count !== required.size + remainders.size) return false
  if (![...required].every((id) => Object.hasOwn(fields, id))) return false
  return count === required.size || [...remainders].every((id) => Object.hasOwn(fields, id))
}
