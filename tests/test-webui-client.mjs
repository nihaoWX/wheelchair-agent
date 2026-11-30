// Guards the hand-authored dsh client entry that remains after the old frontend was deleted: it must
// load through the module loader, export apply/inject, and register only the sidebar section and the
// iframe page. No browser or React render is needed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../webui/lib/client.js', import.meta.url), 'utf8')
let loaded = null
vm.runInNewContext(source, {
  window: { __ModuleLoader__: { load: entry => { loaded = entry } } },
})
assert.ok(loaded, 'the client registers with window.__ModuleLoader__')
assert.equal(loaded.id, 'wheelchair-agent-webui')

const react = { useState: () => [null, () => {}], useEffect: () => {} }
const exports = loaded.factory(specifier => {
  if (specifier === 'react') return react
  if (specifier === 'react/jsx-runtime') {
    return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
  }
  throw new Error(`unexpected require: ${specifier}`)
})
assert.equal(typeof exports.apply, 'function')
assert.deepEqual([...exports.inject], ['slots', 'locale'])

const registered = []
const effects = []
const ctx = {
  effect: fn => effects.push(fn()),
  locale: {
    register: (ns, dictionaries) => assert.equal(ns, 'wheelchair-agent-webui') || assert.ok(dictionaries.zh),
    bind: () => key => key,
  },
  slots: {
    inject: (name, fn) => fn(),
    register: (slot, component) => { registered.push([slot.name, slot.key ?? slot.id, component]) },
  },
}
exports.apply(ctx)
assert.deepEqual(registered.map(([name]) => name).sort(), ['main', 'sidebar.panellist'])
assert.equal(registered.find(([name]) => name === 'sidebar.panellist')[1], 'wheelchair-agent')
assert.equal(registered.find(([name]) => name === 'main')[1], 'wheelchair-agent')
assert.equal(effects.length, 1)
console.log('PASS  the dsh client entry registers only the sidebar section and the Rust iframe page')
