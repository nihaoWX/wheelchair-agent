/** Bundle-list math shared by the profile check and sync: template rows vs rows added by hand. */

/**
 * Split a profile's bundle list into the rows the template still carries, the rows it lost and the
 * bundles a person added by hand (installing a third-party dsh plugin means one dependency plus one
 * `dsh.profile.bundles` line). Only the first occurrence of a template name counts as its row; later
 * duplicates and unknown names are extras, kept in their original order. `merged` is what sync writes:
 * the template order, then the extras.
 */
function diffProfileBundles(templateBundles, actualBundles) {
  const remaining = new Map()
  for (const name of templateBundles) remaining.set(name, (remaining.get(name) ?? 0) + 1)
  const extras = []
  const present = new Set()
  for (const name of actualBundles) {
    present.add(name)
    const left = remaining.get(name) ?? 0
    if (left > 0) remaining.set(name, left - 1)
    else extras.push(name)
  }
  const missing = templateBundles.filter(name => !present.has(name))
  let cursor = 0
  for (const name of actualBundles) {
    if (cursor < templateBundles.length && name === templateBundles[cursor]) cursor += 1
  }
  const outOfOrder = missing.length === 0 && cursor < templateBundles.length
  return { extras, missing, outOfOrder, merged: [...templateBundles, ...extras] }
}

export { diffProfileBundles }
