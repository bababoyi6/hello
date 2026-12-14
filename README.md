# Telegram WEB 代理

用一个 Cloudflare Worker 和一个自定义域名，给支持 **WEB 代理** 的 Telegram 客户端提供代理服务。

## 选择一个版本

| 文件 | 适用场景 |
| --- | --- |
| [明文版](./telegram_webproxy.js) | 可读的完整代码，方便检查和修改 |
| [混淆版](./release/telegram_webproxy.js) | 压缩成一行并缩短部分变量名，方便复制部署 |

两个版本功能相同，任选一个即可。混淆只改变代码的呈现方式。

## 本次更新

- 上传拥塞缓解后，等待发送的数据可以更早继续传输。
- 备用连接失败后会及时尝试其他可用上游。升级后已经关闭的连接会触发回退。
- 下载时按共享缓存余量缩小 TCP 读取。WebSocket 缓冲满时，等可发送后再分配大块加密临时缓冲。

已通过本地传输、workerd 回环及旧链接升级和回退检查。实际网络吞吐和受限网络可达性仍待实网验证。

## 部署

1. 打开上面的文件，点 **Copy raw file** 复制完整代码。新建 Cloudflare Worker，替换默认代码，保存并部署。
2. 在 Worker 的「设置 → 变量和密钥」添加名为 `p` 的 **Secret**，用密码管理器生成至少 16 个字符的随机密码，保存并重新部署。
3. 在「域和路由」绑定自定义域名。证书生效后打开 `https://你的域名/admin`，用 `p` 登录。点「一键复制」，在 Telegram 中打开链接并启用。密码和代理链接都请私下保存。

## 更新和回滚

先记下当前部署版本，再用任一版本的完整 JS 替换旧代码。同一域名和 `p` 下，原代理链接可继续使用。更新后用原链接确认能连接、收发消息。需要回滚时，在 Worker 的 **Deployments** 选回前一版。

## 源码和许可

基于 [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy/tree/e565c57ff58656fd544755f67e1c266148c0b88f) 修改，按 [GPL-3.0-only](./LICENSE) 分发。[本版对应的源码与构建脚本](https://github.com/bababoyi6/hello/tree/0f0966b3cca766b1e0a892af0f6b92a2d055b218) 可用于复现两份 JS。
