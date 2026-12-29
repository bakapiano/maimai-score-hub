# Mini Program Dual-Platform Rules (WeChat + QQ)

The mini program in `wechat-miniprogram/` uses a **single native source tree** (`miniprogram/`) that compiles to **both**:

- **WeChat Mini Program** (`dist/wechat/` — `.wxml` / `.wxss` / `wx:` / `wx.*`)
- **QQ Mini Program** (`dist/qq/` — `.qml` / `.qss` / `qq:` / `qq.*`)

## Mandatory Rules

1. **Always edit `miniprogram/` only** — never hand-edit generated files inside `dist/wechat/` or `dist/qq/`.
2. **Zero WeChat-only third-party UI libraries**:
   - Do **NOT** re-introduce `tdesign-miniprogram` or `.wxs`-dependent component packs.
   - Use the native cross-platform components under `miniprogram/components/` (`msh-popup`, `msh-skeleton`, `msh-heatmap`, `msh-export-score-card`, `msh-compact-score-card`, `msh-score-summary`, `msh-score-detail-popup`, `msh-all-filter-panel`, `msh-brand-loader`) and `custom-tab-bar/`.
3. **Platform API compatibility**:
   - Never call `wx.login` / `wx.getPhoneNumber` or other WeChat-only identity APIs (auth uses friend code / cabinet QR / password).
   - Never call `wx.chooseMedia` directly — always use `chooseSingleImage()` from `miniprogram/utils/platform.ts` (automatically falls back to `qq.chooseImage` on QQ Mini Program).
   - Never rely on runtime `typeof wx` checks outside `utils/platform.ts` / `build-targets.cjs`-safe code.
4. **Theme tokens**:
   - Every `@token` referenced in `miniprogram/app.json` MUST exist in `miniprogram/theme.json` (`light`) so `scripts/build-targets.cjs` resolves them into concrete values for `dist/qq/app.json`.
   - Runtime light/dark switching uses CSS class tokens (`theme-dark` / `theme-light`) and `custom-tab-bar`.
5. **Mandatory verification before finishing any change**:
   ```bash
   npm run verify:dual
   ```
   This runs `tsc --noEmit`, builds both `dist/wechat` and `dist/qq`, checks zero TDesign / zero leftover `wx.*` or `wx:` / zero unresolved `@tokens` / package size `< 1.8 MB`, and executes the pure-`qq` (`wx === undefined`) runtime smoke test.

## Preview / Experience

- **WeChat DevTools**: open `wechat-miniprogram/` directly (or `wechat-miniprogram/dist/wechat/`).
- **QQ 开发者工具**: import `wechat-miniprogram/dist/qq/` (uses `touristappid` for simulator; set `QQ_APPID=<your-appid> npm run build:qq` for real-device preview QR).
