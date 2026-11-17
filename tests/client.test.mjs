import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const clientUrl = new URL('../client.js', import.meta.url)
const source = readFileSync(clientUrl, 'utf8')

// This adapter implements hook storage/commit/cleanup, not handoff behavior.
// All commands, validation, rendering and navigation come from client.js.
function hooks() {
  const cells = []
  let cursor = 0
  let component, props, tree
  let mounted = true
  let dirty = false
  let effects = []
  let writesAfterUnmount = 0
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      if (!cells[index]) cells[index] = { value: initial }
      return [cells[index].value, value => {
        if (!mounted) writesAfterUnmount++
        if (!Object.is(cells[index].value, value)) {
          cells[index].value = value
          dirty = true
        }
      }]
    },
    useRef(initial) {
      const index = cursor++
      return cells[index] ??= { current: initial }
    },
    useCallback(callback, deps) {
      const index = cursor++
      if (!same(cells[index]?.deps, deps)) cells[index] = { deps, callback }
      return cells[index].callback
    },
    useLayoutEffect(effect, deps) {
      const index = cursor++
      if (!same(cells[index]?.deps, deps)) {
        const previous = cells[index]
        const cell = cells[index] = { deps }
        effects.push(() => {
          previous?.cleanup?.()
          cell.cleanup = effect()
        })
      }
    },
  }
  function render(nextProps = props) {
    props = nextProps
    let iterations = 0
    do {
      assert.ok(iterations++ < 10, 'render must settle')
      cursor = 0
      dirty = false
      tree = component(props)
      const pending = effects
      effects = []
      pending.forEach(effect => effect())
    } while (dirty)
    return tree
  }
  return {
    React,
    mount(fn, initial) { component = fn; return render(initial) },
    render,
    unmount() { mounted = false; cells.forEach(cell => cell.cleanup?.()) },
    get writesAfterUnmount() { return writesAfterUnmount },
  }
}

function descendants(tree, type) {
  if (!tree || typeof tree !== 'object') return []
  return [...(tree.type === type ? [tree] : []), ...tree.children.flatMap(child => descendants(child, type))]
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const success = (id = 'new-session') => ({ ok: true, value: { result: { kind: 'success', text: `Created lightweight Session: ${id}` } } })

function setup({ snapshot = { running: false }, response = success(), language = 'en', placement, openError } = {}) {
  const driver = hooks()
  let descriptor, slot, Component, dictionaries
  const registrations = []
  const disposed = []
  const cleanup = []
  const calls = []
  const opened = []
  const context = vm.createContext({
    window: { __ModuleLoader__: { load(value) { descriptor = value } } },
    Error,
  })
  // The original filename makes V8 attribute coverage to production client.js.
  new vm.Script(source, { filename: fileURLToPath(clientUrl) }).runInContext(context)
  assert.equal(descriptor.id, '@local/dsh-session-handoff')
  const plugin = descriptor.factory(name => {
    assert.equal(name, 'react')
    return driver.React
  })
  const remote = { commands: { execute(...args) {
    calls.push(args)
    return typeof response === 'function' ? response(...args) : response
  } } }
  const uiWorkspace = { openSession(id) {
    if (openError) throw openError
    opened.push(id)
  } }
  plugin.apply({
    remote, uiWorkspace,
    effect(effect, name) { registrations.push(name); cleanup.push(effect()) },
    locale: { register(namespace, value) {
      registrations.push(namespace)
      dictionaries = value
      return () => disposed.push('locale')
    } },
    slots: {
      inject(name, effect) { registrations.push(name); cleanup.push(effect()) },
      register(options, fn) { slot = options; Component = fn; return () => disposed.push('slot') },
    },
  })
  const injected = slot.inject()
  let props = {
    ...injected,
    placement,
    sessionId: 'source-session',
    useSession: selector => selector(snapshot),
    t: (key, values) => dictionaries[language][key].replace('{message}', values?.message ?? ''),
  }
  let tree = driver.mount(Component, props)
  return {
    plugin, slot, injected, registrations, disposed, dictionaries, calls, opened, driver,
    get props() { return props },
    dispose() { cleanup.reverse().forEach(fn => fn()) },
    render(changes = {}) { props = { ...props, ...changes }; tree = driver.render(props); return tree },
    button() { return descendants(tree, 'button')[0] },
    status() { return descendants(tree, 'span')[0] },
    tree() { return tree },
  }
}

test('headless import is safe without window', async () => {
  assert.equal(typeof globalThis.window, 'undefined')
  await import(clientUrl.href)
})

test('real module factory registers locale, slot, dependencies and disposal', () => {
  const app = setup()
  assert.deepEqual(Array.from(app.plugin.inject), ['slots', 'locale', 'remote', 'remote.commands', 'sessions', 'uiWorkspace'])
  assert.deepEqual(app.registrations, ['session-handoff locale', 'session-handoff', 'conversation.composer.dock'])
  assert.equal(app.slot.id, 'session-handoff')
  assert.equal(app.slot.name, 'conversation.composer.dock')
  assert.equal(app.slot.order, 90)
  assert.equal(app.slot.locale, 'session-handoff')
  assert.equal(app.injected.placement, 'dock')
  assert.equal(app.injected.remote, app.props.remote)
  assert.equal(app.injected.uiWorkspace, app.props.uiWorkspace)
  assert.equal(app.button().children[0], 'Lightweight handoff')
  assert.equal(app.button().props.title, 'Compact old context and continue in a clean Session')
  assert.match(descendants(app.tree(), 'div')[0].props.className, /--dock$/)
  assert.match(descendants(app.tree(), 'style')[0].children[0], /var\(--dsw-alias-border/)
  assert.equal(app.status(), undefined)
  app.driver.unmount()
  app.dispose()
  assert.deepEqual(app.disposed, ['slot', 'locale'])
})

test('click executes the actual command then opens the parsed target', async () => {
  const wait = deferred()
  const app = setup({ response: wait.promise, language: 'zh', placement: 'header' })
  assert.equal(app.button().children[0], '轻量续接')
  assert.match(descendants(app.tree(), 'div')[0].props.className, /--header$/)
  const pending = app.button().props.onClick()
  app.render()
  assert.equal(app.button().props.disabled, true)
  assert.equal(app.button().props['aria-busy'], true)
  assert.equal(app.button().children[0], '正在创建…')
  assert.deepEqual(JSON.parse(JSON.stringify(app.calls)), [['source-session', '/handoff', []]])
  assert.deepEqual(app.opened, [])
  wait.resolve(success('target-123'))
  await pending
  app.render()
  assert.deepEqual(app.opened, ['target-123'])
  assert.equal(app.button().props.disabled, false)
  assert.equal(app.button().props['aria-busy'], undefined)
  assert.equal(app.status(), undefined)
})

const failures = [
  ['remote error', { ok: false, error: { code: 'denied', message: 'no permission' } }, 'denied: no permission'],
  ['absent command', { ok: true }, 'the /handoff command is unavailable'],
  ['command error', { ok: true, value: { result: { kind: 'error', text: 'busy source' } } }, 'busy source'],
  ['null response', null, 'invalid_response: invalid command response'],
  ['empty response', {}, 'invalid_response: invalid command response'],
  ['missing remote error', { ok: false, error: {} }, 'invalid_response: invalid command response'],
  ['null value', { ok: true, value: null }, 'the command returned an invalid result'],
  ['missing result', { ok: true, value: {} }, 'the command returned an invalid result'],
  ['unknown result kind', { ok: true, value: { result: { kind: 'mystery', text: 'Created lightweight Session: fake' } } }, 'the command returned an invalid result'],
  ['non-string text', { ok: true, value: { result: { kind: 'success', text: 42 } } }, 'the command returned an invalid result'],
  ...['', 'Created lightweight Session:', 'Created lightweight Session: two ids', 'prefix Created lightweight Session: fake', 'Created lightweight Session: id\ntrailer'].map(text => ['bad target ' + JSON.stringify(text), { ok: true, value: { result: { kind: 'success', text } } }, 'the command returned no new Session id']),
]
for (const [name, response, message] of failures) {
  test(`invalid command response: ${name}`, async () => {
    const app = setup({ response })
    await app.button().props.onClick()
    app.render()
    assert.deepEqual(app.opened, [])
    assert.equal(app.status().props.role, 'status')
    assert.equal(app.status().children[0], `Handoff failed: ${message}`)
    assert.equal(app.button().props.disabled, false)
  })
}

for (const cause of [new Error('offline'), 'plain rejection', null]) {
  test(`thrown command error is visible: ${String(cause)}`, async () => {
    const app = setup({ response: () => { throw cause } })
    await app.button().props.onClick()
    app.render()
    assert.equal(app.status().children[0], `Handoff failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    assert.deepEqual(app.opened, [])
  })
}

test('navigation errors are surfaced and failed requests can retry', async () => {
  const app = setup({ openError: new Error('navigation unavailable') })
  await app.button().props.onClick()
  app.render()
  assert.equal(app.status().children[0], 'Handoff failed: navigation unavailable')
  const wait = deferred()
  app.props.remote.commands.execute = () => wait.promise
  const pending = app.button().props.onClick()
  app.render()
  assert.equal(app.status(), undefined)
  assert.equal(app.button().props.disabled, true)
  wait.resolve(success())
  await pending
})

test('running source disables commands; missing snapshots remain usable', async () => {
  const app = setup({ snapshot: { running: true } })
  assert.equal(app.button().props.disabled, true)
  await app.button().props.onClick()
  assert.deepEqual(app.calls, [])
  for (const snapshot of [undefined, null, {}, { running: 'true' }]) {
    app.render({ useSession: selector => selector(snapshot) })
    assert.equal(app.button().props.disabled, false)
    await app.button().props.onClick()
    app.render()
  }
  assert.equal(app.calls.length, 4)
})

test('duplicate same-tick clicks and pending rerender clicks only execute once', async () => {
  const wait = deferred()
  const app = setup({ response: wait.promise })
  const original = app.button().props.onClick
  const pending = original()
  await original()
  app.render()
  await app.button().props.onClick()
  assert.equal(app.calls.length, 1)
  wait.resolve(success())
  await pending
  app.render()
  await app.button().props.onClick()
  assert.equal(app.calls.length, 2)
})

for (const fail of [false, true]) {
  test(`navigation invalidates pending ${fail ? 'failure' : 'success'} without changing the new request`, async () => {
    const old = deferred()
    const next = deferred()
    const app = setup({ response: id => id === 'source-session' ? old.promise : next.promise })
    const oldClick = app.button().props.onClick
    const pendingOld = oldClick()
    app.render({ sessionId: 'other-session' })
    assert.equal(app.button().props.disabled, false)
    await oldClick() // A retained handler must not execute for its previous session.
    assert.equal(app.calls.length, 1)
    const pendingNext = app.button().props.onClick()
    app.render()
    if (fail) old.reject(new Error('stale error'))
    else old.resolve(success('stale-target'))
    await pendingOld
    app.render()
    assert.equal(app.button().props.disabled, true)
    assert.equal(app.status(), undefined)
    assert.deepEqual(app.opened, [])
    next.resolve(success('fresh-target'))
    await pendingNext
    app.render()
    assert.equal(app.button().props.disabled, false)
    assert.deepEqual(app.opened, ['fresh-target'])
  })

  test(`unmount suppresses pending ${fail ? 'failure' : 'success'} and state writes`, async () => {
    const wait = deferred()
    const app = setup({ response: wait.promise })
    const click = app.button().props.onClick
    const pending = click()
    app.driver.unmount()
    await click()
    if (fail) wait.reject(new Error('unmounted error'))
    else wait.resolve(success())
    await pending
    assert.equal(app.calls.length, 1)
    assert.deepEqual(app.opened, [])
    assert.equal(app.driver.writesAfterUnmount, 0)
  })
}

test('returning to the same session does not revive an old generation', async () => {
  const wait = deferred()
  const app = setup({ response: wait.promise })
  const pending = app.button().props.onClick()
  app.render({ sessionId: 'other-session' })
  app.render({ sessionId: 'source-session' })
  wait.resolve(success('obsolete'))
  await pending
  app.render()
  assert.deepEqual(app.opened, [])
  assert.equal(app.button().props.disabled, false)
})
