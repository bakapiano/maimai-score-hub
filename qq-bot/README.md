# qq-bot — maimai Score Hub Official QQ Bot

无状态 TypeScript / Node.js 22 官方 QQ 机器人服务，支持 **WebSocket**（本地/Mac mini）与 **Webhook + Ed25519**（Server 5 生产）双模式。

完整设计文档见：[docs/specs/qq-bot/README.md](../docs/specs/qq-bot/README.md)

## 快速启动

```bash
npm --prefix ../shared install && npm --prefix ../shared run build
npm install --install-links=true
cp .env.example .env
npm run dev
```

## 测试与验证

```bash
npm run typecheck      # TypeScript 严格检查
npm run test:unit      # L1 单元测试（Ed25519、指令解析、分数线、推分、二维码解码）
npm run test:e2e       # L2 无头 Mock QQ + Mock Score Hub E2E
npm test               # L1 + L2
npm run smoke:dev-bot  # L3a Dev Bot 真网关出站冒烟探针
```
