# Telegram WEB 代理构建源码

此快照包含公开版本对应的源码、构建脚本和锁文件。使用 Node.js 24 安装依赖并复现两份脚本。

```powershell
npm ci
npm run build:release
```

明文输出为 `telegram_webproxy.js`。构建生成的单行版位于 `dist/release/telegram_webproxy.js`，并与快照附带的 `release/telegram_webproxy.js` 逐字节比较。

按 [GPL-3.0-only](./LICENSE) 分发。部署和更新说明见[公开仓库](https://github.com/bababoyi6/hello)。
