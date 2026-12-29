/* eslint-disable no-console */
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const DIST_QQ = path.resolve(__dirname, '..', 'dist', 'qq')

function main() {
  if (!fs.existsSync(DIST_QQ)) {
    throw new Error('dist/qq does not exist; run npm run build:qq first')
  }

  const storage = new Map()
  const calls = []
  let appInstance = null
  const registeredPages = []
  const registeredComponents = []

  const qqMock = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => { storage.set(k, v) },
    removeStorageSync: (k) => { storage.delete(k) },
    request: (opts) => {
      calls.push(['request', opts.url])
      opts.success && opts.success({ statusCode: 200, data: {} })
    },
    uploadFile: (opts) => {
      calls.push(['uploadFile', opts.url])
      opts.success && opts.success({ statusCode: 200, data: '{}' })
    },
    downloadFile: (opts) => {
      calls.push(['downloadFile', opts.url])
      opts.success && opts.success({ statusCode: 200, tempFilePath: '/tmp/mock.png' })
    },
    // Intentionally OMIT chooseMedia to verify platform.ts falls back cleanly to qq.chooseImage!
    chooseImage: (opts) => {
      calls.push(['chooseImage', opts.count])
      opts.success && opts.success({ tempFilePaths: ['/tmp/qq-picked.png'] })
    },
    switchTab: (opts) => { calls.push(['switchTab', opts.url]) },
    navigateTo: (opts) => { calls.push(['navigateTo', opts.url]) },
    reLaunch: (opts) => { calls.push(['reLaunch', opts.url]) },
    pageScrollTo: () => {},
    previewImage: () => {},
    saveImageToPhotosAlbum: (opts) => { opts.success && opts.success({}) },
    scanCode: (opts) => { opts.success && opts.success({ result: 'SGWCMAID' }) },
    setClipboardData: (opts) => { opts.success && opts.success({}) },
    setNavigationBarColor: () => {},
    setTabBarStyle: () => {},
    login: (opts) => {
      calls.push(['login'])
      opts.success && opts.success({ code: 'mock-qq-code' })
    },
    showLoading: () => {},
    hideLoading: () => {},
    showModal: (opts) => { opts.success && opts.success({ confirm: false }) },
    showToast: () => {},
    stopPullDownRefresh: () => {},
  }

  const sandbox = {
    qq: qqMock,
    // wx is intentionally UNDEFINED to guarantee zero accidental WeChat-only globals
    wx: undefined,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    Map,
    Set,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    App: (def) => {
      appInstance = { ...def }
      if (typeof def.onLaunch === 'function') def.onLaunch.call(appInstance)
    },
    getApp: () => appInstance,
    Page: (def) => {
      registeredPages.push(def)
    },
    Component: (def) => {
      registeredComponents.push(def)
    },
  }
  const context = vm.createContext(sandbox)

  const moduleCache = new Map()
  function loadCjs(absPath) {
    let resolved = absPath
    if (!fs.existsSync(resolved) && fs.existsSync(`${resolved}.js`)) {
      resolved = `${resolved}.js`
    }
    if (moduleCache.has(resolved)) {
      return moduleCache.get(resolved).exports
    }
    const mod = { exports: {} }
    moduleCache.set(resolved, mod)
    const code = fs.readFileSync(resolved, 'utf8')
    const wrapper = vm.runInContext(
      `(function(require, module, exports) { ${code}\n })`,
      context,
      { filename: resolved },
    )
    const localRequire = (req) => {
      const target = path.resolve(path.dirname(resolved), req)
      return loadCjs(target)
    }
    wrapper(localRequire, mod, mod.exports)
    return mod.exports
  }

  // 1. Load app.js
  loadCjs(path.join(DIST_QQ, 'app.js'))
  if (!appInstance) throw new Error('app.js did not invoke App()')

  // 2. Load every page and component in dist/qq/app.json
  const appJson = JSON.parse(fs.readFileSync(path.join(DIST_QQ, 'app.json'), 'utf8'))
  for (const p of appJson.pages) {
    loadCjs(path.join(DIST_QQ, `${p}.js`))
  }
  const compPaths = [
    'custom-tab-bar/index.js',
    'components/msh-popup/index.js',
    'components/msh-skeleton/index.js',
    'components/msh-heatmap/index.js',
    'components/msh-export-score-card/index.js',
    'components/msh-compact-score-card/index.js',
    'components/msh-score-summary/index.js',
    'components/msh-score-detail-popup/index.js',
    'components/msh-all-filter-panel/index.js',
    'components/msh-brand-loader/index.js',
    'components/msh-guest-prompt/index.js',
  ]
  for (const cp of compPaths) {
    loadCjs(path.join(DIST_QQ, cp))
  }

    // 3. Test platform.chooseSingleImage fallback & QQ login provider
    const platformMod = loadCjs(path.join(DIST_QQ, 'utils', 'platform.js'))
    if (platformMod.getMiniProgramProvider() !== 'qq') {
      throw new Error(`Expected provider 'qq', got: ${platformMod.getMiniProgramProvider()}`)
    }
    return platformMod
      .miniProgramLogin()
      .then((code) => {
        if (code !== 'mock-qq-code') {
          throw new Error(`Expected QQ login code 'mock-qq-code', got: ${code}`)
        }
        return platformMod.chooseSingleImage(['album'])
      })
      .then((picked) => {
    if (picked !== '/tmp/qq-picked.png') {
      throw new Error(`Expected QQ chooseImage fallback path, got: ${picked}`)
    }
    if (!calls.some((c) => c[0] === 'chooseImage')) {
      throw new Error('qq.chooseImage was not invoked when qq.chooseMedia is undefined')
    }

    // 4. Smoke-invoke custom-tab-bar attached() & pages onLoad()/onShow()
    const ctb = registeredComponents[0]
    if (ctb && ctb.lifetimes && typeof ctb.lifetimes.attached === 'function') {
      ctb.lifetimes.attached.call({
        data: { ...ctb.data },
        setData(patch) { Object.assign(this.data, patch) },
      })
    }

    for (const pg of registeredPages) {
      const inst = {
        ...pg,
        data: JSON.parse(JSON.stringify(pg.data || {})),
        setData(patch) { Object.assign(this.data, patch) },
        getTabBar() { return { setData() {} } },
      }
      if (typeof pg.onLoad === 'function') pg.onLoad.call(inst, {})
    }

    console.log(
      `[verify:qq-runtime] PASSED (app + ${registeredPages.length} pages + ${registeredComponents.length} components loaded with wx===undefined; chooseSingleImage fell back to qq.chooseImage -> ${picked})`,
    )
  })
}

main().catch((err) => {
  console.error('[verify:qq-runtime] FAILED:', err)
  process.exit(1)
})
