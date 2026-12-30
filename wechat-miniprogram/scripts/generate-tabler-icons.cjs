const fs = require('fs')
const path = require('path')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const FE_NM = path.join(REPO_ROOT, 'frontend', 'node_modules')
const BE_NM = path.join(REPO_ROOT, 'backend', 'node_modules')

const Tabler = require(path.join(FE_NM, '@tabler/icons-react'))
const React = require(path.join(FE_NM, 'react'))
const ReactDOMServer = require(path.join(FE_NM, 'react-dom/server'))
const { createCanvas, Image } = require(path.join(BE_NM, '@napi-rs/canvas'))

const ICON_SPECS = [
  // Navigation & Common
  ['trophyDimmed', 'IconTrophy', '#868e96', 2],
  ['trophyBlue', 'IconTrophy', '#228be6', 2],
  ['rectangle', 'IconRectangle', '#495057', 2],
  ['rectangleDark', 'IconRectangle', '#e9ecef', 2],
  ['rectangleBlue', 'IconRectangle', '#228be6', 2],
  ['rectangleWhite', 'IconRectangle', '#ffffff', 2],
  ['layoutGrid', 'IconLayoutGrid', '#495057', 2],
  ['layoutGridDark', 'IconLayoutGrid', '#e9ecef', 2],
  ['layoutGridBlue', 'IconLayoutGrid', '#228be6', 2],
  ['table', 'IconTable', '#495057', 2],
  ['tableDark', 'IconTable', '#e9ecef', 2],
  ['tableBlue', 'IconTable', '#228be6', 2],
  ['download', 'IconDownload', '#495057', 2],
  ['downloadDark', 'IconDownload', '#c1c2c5', 2],
  ['downloadWhite', 'IconDownload', '#ffffff', 2],
  ['filter', 'IconFilter', '#495057', 2],
  ['filterDark', 'IconFilter', '#c1c2c5', 2],
  ['filterBlue', 'IconFilter', '#228be6', 2],
  ['adjustments', 'IconAdjustments', '#495057', 2],
  ['adjustmentsBlue', 'IconAdjustments', '#228be6', 2],
  ['chevronLeftBlue', 'IconChevronLeft', '#228be6', 2],
  ['chevronRightBlue', 'IconChevronRight', '#228be6', 2],
  ['chevronLeft', 'IconChevronLeft', '#868e96', 2],
  ['chevronRight', 'IconChevronRight', '#868e96', 2],
  ['chevronDown', 'IconChevronDown', '#868e96', 2],
  ['chevronDownBlue', 'IconChevronDown', '#228be6', 2],
  ['chevronUp', 'IconChevronUp', '#868e96', 2],
  ['selector', 'IconSelector', '#868e96', 2],
  ['arrowUpBlue', 'IconChevronUp', '#228be6', 2.4],
  ['arrowDownBlue', 'IconChevronDown', '#228be6', 2.4],
  ['plusBlue', 'IconPlus', '#228be6', 2.4],
  ['minusBlue', 'IconMinus', '#228be6', 2.4],
  ['x', 'IconX', '#868e96', 2],
  ['xDark', 'IconX', '#c1c2c5', 2],
  ['xRed', 'IconX', '#e03131', 2.2],
  ['check', 'IconCheck', '#12b886', 2.2],
  ['checkBlue', 'IconCheck', '#228be6', 2.2],
  ['checkGreen', 'IconCheck', '#0ca678', 2.2],
  ['checkWhite', 'IconCheck', '#ffffff', 2.5],
  ['copy', 'IconCopy', '#868e96', 2],
  ['copyBlue', 'IconCopy', '#228be6', 2],
  ['share', 'IconShare', '#495057', 2],
  ['shareDark', 'IconShare', '#c1c2c5', 2],
  ['shareTeal', 'IconShare', '#0ca678', 2],
  ['bookmark', 'IconBookmark', '#495057', 2],
  ['bookmarkFilled', 'IconBookmarkFilled', '#228be6', 2],
  ['trashRed', 'IconTrash', '#fa5252', 2],
  ['sparklesBlue', 'IconSparkles', '#228be6', 2],
  ['cornerDownLeftBlue', 'IconCornerDownLeft', '#228be6', 2],
  ['calendar', 'IconCalendar', '#495057', 2],
  ['calendarDark', 'IconCalendar', '#c1c2c5', 2],
  ['calendarBlue', 'IconCalendar', '#228be6', 2],
  ['search', 'IconSearch', '#868e96', 2],

  // Login / Sync / Profile
  ['helpCircle', 'IconHelpCircle', '#495057', 2],
  ['helpCircleDark', 'IconHelpCircle', '#c1c2c5', 2],
  ['robot', 'IconRobot', '#868e96', 2],
  ['robotWhite', 'IconRobot', '#ffffff', 2],
  ['send', 'IconSend', '#868e96', 2],
  ['sendDark', 'IconSend', '#c1c2c5', 2],
  ['sendHeading', 'IconSend', '#495057', 2],
  ['sendWhite', 'IconSend', '#ffffff', 2],
  ['qrcode', 'IconQrcode', '#868e96', 2],
  ['qrcodeDark', 'IconQrcode', '#c1c2c5', 2],
  ['qrcodeHeading', 'IconQrcode', '#495057', 2],
  ['upload', 'IconUpload', '#495057', 2],
  ['uploadBlue', 'IconUpload', '#228be6', 2],
  ['scanBlue', 'IconScan', '#228be6', 2],
  ['photo', 'IconPhoto', '#495057', 2],
  ['photoBlue', 'IconPhoto', '#228be6', 2],
  ['cloudUpload', 'IconCloudUpload', '#495057', 2],
  ['cloudUploadDark', 'IconCloudUpload', '#c1c2c5', 2],
  ['refreshBlue', 'IconRefresh', '#1c7ed6', 2],
  ['refreshGreen', 'IconRefresh', '#2f9e44', 2],
  ['refreshGray', 'IconRefresh', '#495057', 2],
  ['clock', 'IconClock', '#868e96', 2],
  ['chartBar', 'IconChartBar', '#868e96', 2],
  ['link', 'IconLink', '#495057', 2],
  ['linkWhite', 'IconLink', '#ffffff', 2],
  ['linkOffRed', 'IconLinkOff', '#fa5252', 2],
  ['alertTriangle', 'IconAlertTriangle', '#868e96', 2],
  ['alertTriangleOrange', 'IconAlertTriangle', '#f76707', 2],
  ['alertTriangleRed', 'IconAlertTriangle', '#fa5252', 2],
  ['infoCircleBlue', 'IconInfoCircle', '#228be6', 2],
  ['bookBlue', 'IconBook', '#228be6', 2],
  ['user', 'IconUser', '#868e96', 2],
  ['userDark', 'IconUser', '#c1c2c5', 2],
  ['userHeading', 'IconUser', '#495057', 2],
  ['userWhite', 'IconUser', '#ffffff', 2],
  ['id', 'IconId', '#868e96', 2],
  ['idWhite', 'IconId', '#ffffff', 2],
  ['login', 'IconLogin2', '#868e96', 2],
  ['loginBlue', 'IconLogin2', '#228be6', 2],
  ['userPlusBlue', 'IconUserPlus', '#228be6', 2],
  ['arrowLeft', 'IconArrowLeft', '#495057', 2],
  ['arrowRight', 'IconArrowRight', '#868e96', 2],

  // ScoreDetail / Settings / About
  ['hash', 'IconHash', '#868e96', 2],
  ['category', 'IconCategory', '#868e96', 2],
  ['versions', 'IconVersions', '#868e96', 2],
  ['tags', 'IconTags', '#868e96', 2],
  ['brandBilibiliWhite', 'IconBrandBilibili', '#ffffff', 2],
  ['brandBilibiliBlue', 'IconBrandBilibili', '#228be6', 2],
  ['brandYoutubeWhite', 'IconBrandYoutube', '#ffffff', 2],
  ['brandGithub', 'IconBrandGithub', '#495057', 2],
  ['brandGithubDark', 'IconBrandGithub', '#e9ecef', 2],
  ['brandQqCyan', 'IconBrandQq', '#15aabf', 2],
  ['brandWechatGreen', 'IconBrandWechat', '#07c160', 2],
  ['brandQqOrange', 'IconBrandQq', '#fd7e14', 2],
  ['users', 'IconUsers', '#495057', 2],
  ['usersDark', 'IconUsers', '#c1c2c5', 2],
  ['settings', 'IconSettings', '#495057', 2],
  ['settingsDark', 'IconSettings', '#c1c2c5', 2],
  ['sun', 'IconSun', '#495057', 2],
  ['sunAmber', 'IconSun', '#f59f00', 2],
  ['moon', 'IconMoon', '#868e96', 2],
  ['moonBlue', 'IconMoon', '#228be6', 2],
  ['deviceMobile', 'IconDeviceMobile', '#495057', 2],
  ['deviceMobileBlue', 'IconDeviceMobile', '#228be6', 2],
  ['deviceDesktop', 'IconDeviceDesktop', '#495057', 2],
  ['deviceDesktopBlue', 'IconDeviceDesktop', '#228be6', 2],
  // Bottom tab bar (AuthedLayout.tsx MobileBottomNav exact icons & per-tab active colors)
  ['tabSyncInactive', 'IconRefresh', '#868e96', 2],
  ['tabSyncActive', 'IconRefresh', '#1c7ed6', 2],
  ['tabSyncInactiveDark', 'IconRefresh', '#909296', 2],
  ['tabSyncActiveDark', 'IconRefresh', '#4dabf7', 2],
  ['tabScoresInactive', 'IconMusic', '#868e96', 2],
  ['tabScoresActive', 'IconMusic', '#ae3ec9', 2],
  ['tabScoresInactiveDark', 'IconMusic', '#909296', 2],
  ['tabScoresActiveDark', 'IconMusic', '#da77f2', 2],
  ['tabSettingsInactive', 'IconSettings', '#868e96', 2],
  ['tabSettingsActive', 'IconSettings', '#495057', 2],
  ['tabSettingsInactiveDark', 'IconSettings', '#909296', 2],
  ['tabSettingsActiveDark', 'IconSettings', '#e9ecef', 2],

  // Button / input / heading icons (origin/main parity)
  ['externalLinkBlue', 'IconExternalLink', '#228be6', 2],
  ['key', 'IconKey', '#868e96', 2],
  ['password', 'IconPassword', '#868e96', 2],
  ['loginWhite', 'IconLogin2', '#ffffff', 2],
  ['qrcodeWhite', 'IconQrcode', '#ffffff', 2],
  ['loginActionWhite', 'IconLogin', '#ffffff', 2],
  ['userCog', 'IconUserCog', '#495057', 2],
  ['userCogDark', 'IconUserCog', '#c1c2c5', 2],
  ['worldOffRed', 'IconWorldOff', '#fa5252', 2],
  ['copyWhite', 'IconCopy', '#ffffff', 2],
  ['refreshWhite', 'IconRefresh', '#ffffff', 2],
  ['calendarStar', 'IconCalendarStar', '#495057', 2],
  ['calendarStarBlue', 'IconCalendarStar', '#228be6', 2],
  ['history', 'IconHistory', '#495057', 2],
  ['historyBlue', 'IconHistory', '#228be6', 2],
  ['list', 'IconList', '#495057', 2],
  ['listBlue', 'IconList', '#228be6', 2],

  ['logoutRed', 'IconLogout', '#fa5252', 2],
  ['lock', 'IconLock', '#868e96', 2],
  ['lockDark', 'IconLock', '#909296', 2],
]

function renderSvg(componentName, color, strokeWidth = 2) {
  const Comp = Tabler[componentName]
  if (!Comp) {
    throw new Error(`Tabler icon not found: ${componentName}`)
  }
  let svg = ReactDOMServer.renderToStaticMarkup(
    React.createElement(Comp, {
      size: 24,
      stroke: strokeWidth,
      color,
    })
  )
  // Clean class attribute & normalize spacing
  svg = svg.replace(/\sclass="[^"]*"/g, '').replace(/>\s+</g, '><').trim()
  return svg
}

function toDataUri(svg) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const outDirUtils = path.join(__dirname, '..', 'miniprogram', 'utils')
const outDirIcons = path.join(__dirname, '..', 'miniprogram', 'assets', 'icons')
fs.mkdirSync(outDirUtils, { recursive: true })
fs.mkdirSync(outDirIcons, { recursive: true })

const entries = ICON_SPECS.map(([key, comp, color, sw]) => {
  const svg = renderSvg(comp, color, sw)
  return `  ${key}: '${toDataUri(svg)}',`
})

const tsContent = `// AUTO-GENERATED by scripts/generate-tabler-icons.cjs from @tabler/icons-react.
// Do NOT edit manually; re-run: node scripts/generate-tabler-icons.cjs

export const ICONS = {
${entries.join('\n')}
} as const

export type IconKey = keyof typeof ICONS

export function pickIcons<K extends IconKey>(keys: readonly K[]): Pick<typeof ICONS, K> {
  const out = {} as Pick<typeof ICONS, K>
  for (let i = 0; i < keys.length; i++) {
    out[keys[i]] = ICONS[keys[i]]
  }
  return out
}
`

fs.writeFileSync(path.join(outDirUtils, 'icons.ts'), tsContent, 'utf8')
console.log(`Generated ${ICON_SPECS.length} Tabler SVG icons -> miniprogram/utils/icons.ts (${(tsContent.length / 1024).toFixed(1)} KB)`)

// Regenerate 12 native tabBar PNGs (81x81px) from genuine Tabler icons
const TAB_DEFS = [
  ['sync', 'IconRefresh', '#1c7ed6', '#4dabf7'],
  ['scores', 'IconMusic', '#ae3ec9', '#da77f2'],
  ['settings', 'IconSettings', '#495057', '#e9ecef'],
]

function renderSvgToPng(svg, size = 81) {
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, size, size)
  const img = new Image()
  img.src = Buffer.from(svg, 'utf8')
  const pad = Math.round(size * 0.14)
  const drawSize = size - pad * 2
  ctx.drawImage(img, pad, pad, drawSize, drawSize)
  return canvas.toBuffer('image/png')
}

let pngCount = 0
for (const [slug, comp, activeLight, activeDark] of TAB_DEFS) {
  const variants = [
    ['', '#868e96'],
    ['-active', activeLight],
    ['-dark', '#909296'],
    ['-active-dark', activeDark],
  ]
  for (const [suffix, color] of variants) {
    const svg = renderSvg(comp, color, 2)
      .replace('width="24"', 'width="81"')
      .replace('height="24"', 'height="81"')
    const buf = renderSvgToPng(svg, 81)
    const outPath = path.join(outDirIcons, `tab-${slug}${suffix}.png`)
    fs.writeFileSync(outPath, buf)
    pngCount++
  }
}
console.log(`Generated ${pngCount} genuine Tabler tabBar PNGs -> miniprogram/assets/icons/tab-*.png`)
