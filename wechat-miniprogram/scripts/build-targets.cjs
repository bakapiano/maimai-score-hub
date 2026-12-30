/* eslint-disable no-console */
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const sass = require('sass')

const ROOT = path.resolve(__dirname, '..')
const SRC_DIR = path.join(ROOT, 'miniprogram')
const DIST_ROOT = path.join(ROOT, 'dist')

const MAX_PACKAGE_BYTES = 1800 * 1024 // keep comfortably below 2 MB limit
const WECHAT_APPID = 'wx33226c677d95ea89'

const args = process.argv.slice(2)
const mode = args.find((a) => a === 'wechat' || a === 'qq' || a === 'all') || 'all'
const doVerify = args.includes('--verify')
const targets = mode === 'all' ? ['wechat', 'qq'] : [mode]

/**
 * Lightweight JS tokenizer rewrite: replaces identifier `wx` only when used
 * as runtime global `wx.` or `typeof wx`, leaving string literals, template
 * literals, regex literals (best-effort), and comments untouched.
 */
function rewriteWxToQqInJs(code) {
  let out = ''
  let i = 0
  const len = code.length

  const isIdentStart = (ch) =>
    (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
  const isIdentPart = (ch) =>
    isIdentStart(ch) || (ch >= '0' && ch <= '9')

  while (i < len) {
    const ch = code[i]
    const next = code[i + 1]

    // Line comment
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i + 2)
      if (end === -1) {
        out += code.slice(i)
        break
      }
      out += code.slice(i, end + 1)
      i = end + 1
      continue
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      if (end === -1) {
        out += code.slice(i)
        break
      }
      out += code.slice(i, end + 2)
      i = end + 2
      continue
    }

    // Single/double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < len) {
        if (code[j] === '\\') {
          j += 2
          continue
        }
        if (code[j] === quote) {
          j += 1
          break
        }
        j += 1
      }
      out += code.slice(i, j)
      i = j
      continue
    }

    // Template literal
    if (ch === '`') {
      let j = i + 1
      out += '`'
      while (j < len) {
        if (code[j] === '\\') {
          out += code.slice(j, j + 2)
          j += 2
          continue
        }
        if (code[j] === '`') {
          out += '`'
          j += 1
          break
        }
        if (code[j] === '$' && code[j + 1] === '{') {
          out += '${'
          j += 2
          let depth = 1
          const exprStart = j
          while (j < len && depth > 0) {
            const c = code[j]
            if (c === '"' || c === "'") {
              const q = c
              j += 1
              while (j < len) {
                if (code[j] === '\\') j += 2
                else if (code[j] === q) { j += 1; break }
                else j += 1
              }
              continue
            }
            if (c === '{') depth += 1
            else if (c === '}') depth -= 1
            j += 1
          }
          const expr = code.slice(exprStart, j - 1)
          out += rewriteWxToQqInJs(expr) + '}'
          continue
        }
        out += code[j]
        j += 1
      }
      i = j
      continue
    }

    // Identifier token
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < len && isIdentPart(code[j])) j += 1
      const word = code.slice(i, j)
      // Check previous non-whitespace char to avoid rewriting property access like `foo.wx`
      let p = i - 1
      while (p >= 0 && /\s/.test(code[p])) p -= 1
      const prevChar = p >= 0 ? code[p] : ''
      if (word === 'wx' && prevChar !== '.') {
        let k = j
        while (k < len && /\s/.test(code[k])) k += 1
        const nextChar = k < len ? code[k] : ''
        // Check if preceded by `typeof `
        const beforeSlice = out.slice(Math.max(0, out.length - 12))
        const isTypeof = /\btypeof\s+$/.test(beforeSlice)
        if (nextChar === '.' || isTypeof || prevChar === '(' && nextChar === ')') {
          out += 'qq'
          i = j
          continue
        }
        // Also handle `const wxAny = wx;` or `wx as ...` (compiled to `const wxAny = wx`)
        if (nextChar === ';' || nextChar === ',' || nextChar === ')' || nextChar === ']' || nextChar === '}') {
          if (/\btypeof\s+$/.test(beforeSlice) || /=\s*$/.test(beforeSlice)) {
            out += 'qq'
            i = j
            continue
          }
        }
      }
      out += word
      i = j
      continue
    }

    out += ch
    i += 1
  }

  return out
}

function rewriteWxmlToQml(wxml) {
  return wxml.replace(/\bwx:(if|elif|else|for|for-item|for-index|key)(?=[\s=>/])/g, 'qq:$1')
}

function resolveThemeTokens(obj, lightMap) {
  if (typeof obj === 'string' && obj.startsWith('@')) {
    const key = obj.slice(1)
    if (Object.prototype.hasOwnProperty.call(lightMap, key)) {
      return lightMap[key]
    }
    throw new Error(`Unresolved @token in app.json for QQ target: ${obj}`)
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => resolveThemeTokens(item, lightMap))
  }
  if (obj && typeof obj === 'object') {
    const res = {}
    for (const [k, v] of Object.entries(obj)) {
      res[k] = resolveThemeTokens(v, lightMap)
    }
    return res
  }
  return obj
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function cleanDir(dirPath) {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true })
  }
  ensureDir(dirPath)
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'miniprogram_npm' || entry.name === '.DS_Store') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

function getDirSize(dir) {
  let total = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += getDirSize(full)
    else total += fs.statSync(full).size
  }
  return total
}

function buildTarget(target) {
  const outDir = path.join(DIST_ROOT, target)
  cleanDir(outDir)

  const themeJsonPath = path.join(SRC_DIR, 'theme.json')
  const themeData = fs.existsSync(themeJsonPath)
    ? JSON.parse(fs.readFileSync(themeJsonPath, 'utf8'))
    : { light: {} }

  const files = walkFiles(SRC_DIR)
  let jsCount = 0
  let cssCount = 0
  let tplCount = 0
  let jsonCount = 0
  let assetCount = 0

  for (const srcPath of files) {
    const rel = path.relative(SRC_DIR, srcPath)
    const relPosix = rel.replace(/\\/g, '/')
    const ext = path.extname(srcPath).toLowerCase()

    // Skip WeChat-only files in QQ target
    if (target === 'qq' && (relPosix === 'theme.json' || relPosix === 'sitemap.json')) {
      continue
    }
    // Skip SCSS partial-only styles/tokens.scss (already @imported into app.scss)
    if (relPosix === 'styles/tokens.scss') {
      continue
    }

    const destBase = path.join(outDir, rel)
    ensureDir(path.dirname(destBase))

    if (ext === '.ts') {
      if (relPosix.endsWith('.d.ts')) continue
      const source = fs.readFileSync(srcPath, 'utf8')
      const transformed = esbuild.transformSync(source, {
        loader: 'ts',
        target: 'es2019',
        format: 'cjs',
        charset: 'utf8',
      })
      let js = transformed.code
      js = js.replace(/(['"])__MSH_MP_PROVIDER__\1/g, `'${target}'`)
      if (target === 'qq') {
        js = rewriteWxToQqInJs(js)
      }
      const outPath = destBase.replace(/\.ts$/, '.js')
      fs.writeFileSync(outPath, js, 'utf8')
      jsCount += 1
    } else if (ext === '.scss') {
      const compiled = sass.compile(srcPath, {
        style: 'compressed',
        silenceDeprecations: ['import'],
      })
      let css = compiled.css
      if (target === 'qq') {
        css = css.replace(/\.wxss\b/g, '.qss')
      }
      const outPath = destBase.replace(/\.scss$/, target === 'qq' ? '.qss' : '.wxss')
      fs.writeFileSync(outPath, css, 'utf8')
      cssCount += 1
    } else if (ext === '.wxml') {
      const tpl = fs.readFileSync(srcPath, 'utf8')
      if (target === 'qq') {
        const outPath = destBase.replace(/\.wxml$/, '.qml')
        fs.writeFileSync(outPath, rewriteWxmlToQml(tpl), 'utf8')
      } else {
        fs.writeFileSync(destBase, tpl, 'utf8')
      }
      tplCount += 1
    } else if (ext === '.json') {
      let content = fs.readFileSync(srcPath, 'utf8')
      if (target === 'qq' && relPosix === 'app.json') {
        const appObj = JSON.parse(content)
        delete appObj.darkmode
        delete appObj.themeLocation
        delete appObj.lazyCodeLoading
        delete appObj.sitemapLocation
        const resolved = resolveThemeTokens(appObj, themeData.light || {})
        content = JSON.stringify(resolved, null, 2) + '\n'
      }
      fs.writeFileSync(destBase, content, 'utf8')
      jsonCount += 1
    } else {
      fs.copyFileSync(srcPath, destBase)
      assetCount += 1
    }
  }

  // Write target-specific project.config.json
  const projectConfig =
    target === 'qq'
      ? {
          description: 'maimai Score Hub QQ 小程序构建产物',
          compileType: 'miniprogram',
          miniprogramRoot: './',
          projectname: 'maimai-score-hub-qq',
          appid: process.env.QQ_APPID || 'touristappid',
          setting: {
            urlCheck: false,
            es6: false,
            postcss: true,
            minified: true,
            newFeature: true,
            autoAudits: false,
          },
        }
      : {
          description: 'maimai Score Hub 微信小程序预编译产物',
          compileType: 'miniprogram',
          miniprogramRoot: './',
          projectname: 'maimai-score-hub-wechat',
          appid: WECHAT_APPID,
          libVersion: '3.7.1',
          setting: {
            useCompilerPlugins: [],
            es6: false,
            postcss: false,
            minified: false,
            enhance: true,
            minifyWXSS: true,
            minifyWXML: true,
            ignoreUploadUnusedFiles: true,
          },
        }
  fs.writeFileSync(
    path.join(outDir, 'project.config.json'),
    JSON.stringify(projectConfig, null, 2) + '\n',
    'utf8',
  )

  if (target === 'wechat') {
    const privateCfgSrc = path.join(ROOT, 'project.private.config.json')
    if (fs.existsSync(privateCfgSrc)) {
      fs.copyFileSync(privateCfgSrc, path.join(outDir, 'project.private.config.json'))
    }
  }

  const bytes = getDirSize(outDir)
  console.log(
    `[build:${target}] OK -> dist/${target} (${jsCount} js, ${cssCount} ${target === 'qq' ? 'qss' : 'wxss'}, ${tplCount} ${target === 'qq' ? 'qml' : 'wxml'}, ${jsonCount} json, ${assetCount} assets | ${(bytes / 1024).toFixed(1)} KB)`,
  )
  return { outDir, bytes }
}

function scanFilesRecursive(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'miniprogram_npm') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) scanFilesRecursive(full, exts, out)
    else if (exts.includes(path.extname(entry.name).toLowerCase())) out.push(full)
  }
  return out
}

function verifyTarget(target, outDir, bytes) {
  const errors = []
  const tplExt = target === 'qq' ? '.qml' : '.wxml'
  const cssExt = target === 'qq' ? '.qss' : '.wxss'

  if (bytes > MAX_PACKAGE_BYTES) {
    errors.push(`dist/${target} size ${(bytes / 1024).toFixed(1)} KB exceeds ${(MAX_PACKAGE_BYTES / 1024).toFixed(0)} KB`)
  }

  // Zero TDesign check
  const allTextFiles = scanFilesRecursive(outDir, ['.js', '.json', tplExt, cssExt])
  for (const f of allTextFiles) {
    const rel = path.relative(outDir, f)
    const content = fs.readFileSync(f, 'utf8')
    if (/tdesign-miniprogram|\bt-popup\b|\bt-skeleton\b/.test(content)) {
      errors.push(`Forbidden TDesign reference in dist/${target}/${rel}`)
    }
    if (target === 'qq') {
      if (f.endsWith('.qml') && /\bwx:(if|elif|else|for|for-item|for-index|key)\b/.test(content)) {
        errors.push(`Leftover wx: directive in dist/qq/${rel}`)
      }
      if (f.endsWith('.js')) {
        // Strip single/double quoted strings and comments before checking bare wx.
        const stripped = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '')
          .replace(/"(?:\\.|[^"\\])*"/g, '""')
          .replace(/'(?:\\.|[^'\\])*'/g, "''")
        if (/\bwx\./.test(stripped) || /\btypeof\s+wx\b/.test(stripped)) {
          errors.push(`Leftover bare wx runtime call in dist/qq/${rel}`)
        }
      }
    }
  }

  // app.json verification
  const appJson = JSON.parse(fs.readFileSync(path.join(outDir, 'app.json'), 'utf8'))
  if (target === 'qq' && /"@/.test(JSON.stringify(appJson))) {
    errors.push('Unresolved @token left in dist/qq/app.json')
  }
  for (const p of appJson.pages || []) {
    for (const ext of ['.js', tplExt, cssExt, '.json']) {
      const fp = path.join(outDir, `${p}${ext}`)
      if (!fs.existsSync(fp)) {
        errors.push(`Missing page artifact dist/${target}/${p}${ext}`)
      }
    }
  }

  // usingComponents resolution check
  const jsonFiles = scanFilesRecursive(outDir, ['.json'])
  for (const jf of jsonFiles) {
    const obj = JSON.parse(fs.readFileSync(jf, 'utf8'))
    const comps = obj.usingComponents || {}
    for (const [name, compPath] of Object.entries(comps)) {
      const resolvedBase = compPath.startsWith('/')
        ? path.join(outDir, compPath.slice(1))
        : path.resolve(path.dirname(jf), compPath)
      for (const ext of ['.js', tplExt, cssExt, '.json']) {
        if (!fs.existsSync(`${resolvedBase}${ext}`)) {
          errors.push(`Missing component "${name}" artifact ${path.relative(outDir, `${resolvedBase}${ext}`)} (referenced by ${path.relative(outDir, jf)})`)
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error(`[verify:${target}] FAILED with ${errors.length} error(s):`)
    for (const e of errors) console.error('  -', e)
    process.exit(1)
  }
  console.log(`[verify:${target}] PASSED (0 TDesign, 0 unresolved tokens/refs, ${(bytes / 1024).toFixed(1)} KB < ${(MAX_PACKAGE_BYTES / 1024).toFixed(0)} KB)`)
}

// Verify zero TDesign in source tree as well when --verify is set
if (doVerify) {
  const srcFiles = scanFilesRecursive(SRC_DIR, ['.ts', '.json', '.wxml', '.scss'])
  for (const f of srcFiles) {
    const content = fs.readFileSync(f, 'utf8')
    if (/tdesign-miniprogram|\bt-popup\b|\bt-skeleton\b/.test(content)) {
      console.error(`[verify:source] Forbidden TDesign reference in ${path.relative(ROOT, f)}`)
      process.exit(1)
    }
  }
}

for (const t of targets) {
  const { outDir, bytes } = buildTarget(t)
  if (doVerify) verifyTarget(t, outDir, bytes)
}
