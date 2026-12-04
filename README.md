# Telegram WEB 代理

用一个 Cloudflare Worker 运行个人 Telegram WEB 代理。部署只需一个 Cloudflare 账号、一个自定义域名和密钥 `p`。请使用支持 **WEB 代理**的 Telegram 客户端。

## 部署与使用

1. 在 Cloudflare Dashboard 创建一个 **Worker**。打开 **编辑代码**，用 [telegram_webproxy.js](./telegram_webproxy.js) 的完整内容替换默认代码并部署。
2. 在 **设置 → 变量和密钥** 添加名为 `p` 的 **Secret**。用密码管理器生成一条独立的随机密码，长度至少 16 字符，保存后部署。
3. 在 **设置 → 域和路由** 添加 **自定义域**。证书生效后，打开 `https://你的域名/admin`，用 `p` 登录。复制生成的 `tg://webproxy` 链接，在 Telegram 中打开并启用。

## 更新与诊断

升级前保存当前部署版本，然后替换 Worker 中的完整 JS。同域名、同 `p` 的部署可继续使用原代理链接。请把密码和代理链接都当作私密凭据保存。需要回滚时，在 Dashboard 的 **Deployments** 选择前一部署，或重新上传此前保存的完整 JS。 [Cloudflare 回滚文档](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

如果 Telegram 长时间显示「连接中」，在 `/admin` 打开 **连接检查**，确认这台设备能否访问代理站点。需要排查时可展开 **详细记录**，查看当前 Worker 实例的连接情况。

## 开发

使用 Node.js 24。开发源码位于 `src/`，运行 `npm run build:source` 生成仓库根目录的独立 `telegram_webproxy.js`。使用 `npm ci`、`npm test` 和 `npm run test:runtime` 验证，`npm run build:workers` 生成发布包及校验值。

[首次连接改进](./docs/first-connect.md) · [近期传输与后台改进](./docs/performance-follow-up.md) · [性能、稳定性与安全报告](./docs/performance-reliability.md) · [中国大陆网络验收](./docs/network-acceptance.md) · [历史源码审计](./docs/optimization-audit.md)

[GPL-3.0 许可证](./LICENSE)
