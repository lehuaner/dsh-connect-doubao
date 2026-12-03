// Reproduce the web-route registration sequence of apply() against a stub
// webServer, to see whether the rebuilt lib throws between checkin and catalog.
const mod = await import('../lib/index.js')
console.log('module loaded:', Object.keys(mod).slice(0, 8).join(', '))

const registered = []
const stubWebCtx = {
  webServer: {
    register(route) {
      registered.push(route.path)
      return () => {}
    },
  },
}

// Drive apply with a stub ctx: quota -> checkin -> catalog -> save -> auth -> stats.
let applied = false
const ctx = {
  inject(deps, fn) {
    if (deps.includes('webServer')) fn(stubWebCtx)
  },
  effect() {
    return () => {}
  },
  llm: {
    registerAdapter() { return () => {} },
    registerConfigurableProviders() { return () => {} },
    registerModelDiscovery() { return () => {} },
  },
  logger: { info() {}, warn() {}, error(...a) { console.log('LOGGER.ERROR:', ...a) } },
  on() {},
}
try {
  mod.apply(ctx, { enabledModelIds: [], toolEmulation: true, profileDir: '', contextLimits: {} })
  applied = true
} catch (error) {
  console.log('APPLY THREW:', error?.stack ?? error)
}
console.log('applied:', applied)
console.log('routes registered:', registered.join(', '))
