# Telegram WEB 代理

用一个 Cloudflare Worker 跑自己的 Telegram WEB 代理。你需要一个自定义域名，以及支持 WEB 代理的 Telegram 客户端。

## 怎么装

1. 在 Cloudflare 新建一个 Worker，把 [telegram_webproxy.js](./telegram_webproxy.js) 的完整内容粘进去，保存并部署。
2. 在 Worker 的设置里添加一个名为 `p` 的 **Secret**，用至少 16 个字符的随机密码，保存后重新部署。
3. 给 Worker 绑定自定义域名。打开 `https://你的域名/admin`，用 `p` 登录，点「一键复制」，把链接在 Telegram 里打开并启用。

## 更新和回滚

更新时替换整份 JS。域名和 `p` 保持原样，之前的代理链接就能继续用。要回滚，在 Worker 的 **Deployments** 里选回前一版。

## 想用单行版

用 Node.js 24，在仓库目录运行 `npm ci`，再运行 `npm run build:release`。等验证跑完，拿 `dist/release/telegram_webproxy.js` 按上面三步部署。

[源码](./src) · [测试和性能结果](./docs/release-performance.md) · [许可证](./LICENSE)
