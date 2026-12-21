import { isDeepStrictEqual as equal } from 'node:util'

// Old daemons can omit new optional response fields. Keep the rest of the
// generated schema exact, including request fields, scopes and required lists.
export function compatibleDaemonSchema(previous, current) {
  if (equal(previous, current)) return true
  const candidate = structuredClone(current)
  for (const [index, method] of candidate.methods.entries()) {
    const before = previous.methods[index]?.result
    const result = method.result
    if (!before || equal(before, result)) continue

    // koko-schema also publishes some results as standalone named types.
    const name = result.title
    const mirrored = name && equal(candidate.types[name], result) && equal(previous.types[name], before)
    removeOptionalAdditions(before, result)
    for (const [key, definition] of Object.entries(result.$defs ?? {})) {
      removeOptionalAdditions(before.$defs?.[key], definition)
    }
    if (mirrored) candidate.types[name] = result
  }
  return equal(previous, candidate)
}

function removeOptionalAdditions(before, current) {
  if (current.type !== 'object' || !current.properties || !before?.properties) return
  // Only plain records. A new property can change validation in a map,
  // closed object or conditional schema even if it isn't required.
  const plain = ['$schema', '$defs', 'title', 'description', 'type', 'properties', 'required']
  if (Object.keys(current).some(key => !plain.includes(key))) return
  for (const key of Object.keys(current.properties)) {
    if (!Object.hasOwn(before.properties, key) && !current.required?.includes(key)) delete current.properties[key]
  }
}
