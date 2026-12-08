# Telegram WEB 代理

用一个 Cloudflare Worker 运行个人 Telegram WEB 代理。部署只需一个 Cloudflare 账号、一个自定义域名和密钥 `p`。请使用支持 **WEB 代理**的 Telegram 客户端。

## 部署与使用

1. 在 Cloudflare Dashboard 创建一个 **Worker**。打开 **编辑代码**，用正式发布包中的 `telegram_webproxy.js` 的完整内容替换默认代码并部署。仓库里的 [可读版](./telegram_webproxy.js) 也可以直接部署。
2. 在 **设置 → 变量和密钥** 添加名为 `p` 的 **Secret**。用密码管理器生成一条独立的随机密码，长度至少 16 字符，保存后部署。
3. 在 **设置 → 域和路由** 添加 **自定义域**。证书生效后，打开 `https://你的域名/admin`，用 `p` 登录。复制生成的 `tg://webproxy` 链接，在 Telegram 中打开并启用。

## 更新与回滚

升级前保存当前部署版本，然后替换 Worker 中的完整 JS。同域名、同 `p` 的部署可继续使用原代理链接。请把密码和代理链接都当作私密凭据保存。需要回滚时，在 Dashboard 的 **Deployments** 选择前一部署，或重新上传此前保存的完整 JS。 [Cloudflare 回滚文档](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## 开发

使用 Node.js 24。开发源码位于 `src/`，运行 `npm run build:source` 生成仓库根目录的独立 `telegram_webproxy.js`。使用 `npm ci`、`npm test` 和 `npm run test:runtime` 验证，`npm run build:workers` 生成发布包及校验值。

## 正式发布构建

在仓库中运行 `npm ci` 安装锁定的开发依赖，然后执行 `npm run build:release`。这条命令生成 JS 并校验单行格式和模块接口，再用发布版 JS 跑 Node 和 workerd 回归，对比可读版和发布版的本地性能。两个版本的 32 Lane 稳定性测试各运行 120 秒，完整命令需要几分钟。

默认构建保留 Worker 传输主体的控制流和标识符，对 Bridge 与后台的内嵌脚本做独立静态压缩和标识符缩写。

- 粘贴到 Cloudflare Dashboard 的文件是 `dist/release/telegram_webproxy.js`。
- 构建命令打印发布文件的 SHA-256。可运行 `sha256sum dist/release/telegram_webproxy.js`，或在 PowerShell 运行 `Get-FileHash dist/release/telegram_webproxy.js -Algorithm SHA256` 后比对校验值。
- 本地性能结果保存在 `dist/release-benchmarks/`。发布件内保留 GPL-3.0 SPDX 声明，对应源码和许可证位于本仓库。需要回滚时按上面的步骤选择前一部署。

[单行发布验收](./docs/release-performance.md) · [首次连接改进](./docs/first-connect.md) · [近期传输与后台改进](./docs/performance-follow-up.md) · [性能、稳定性与安全报告](./docs/performance-reliability.md) · [中国大陆网络验收](./docs/network-acceptance.md) · [历史源码审计](./docs/optimization-audit.md)

[GPL-3.0 许可证](./LICENSE)
