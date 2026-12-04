# 分片上传与后台改进

2026-12-04。本轮以此前本机候选 `86078d75ab457b99f92d5aec1231b1750c3e18d8815cfb25d84edcf58b4066c1` 为直接对照。快照与原始输出保存于 `dist/hello-follow-up/`，此前审计分支和远端 main 的数据见[第一轮报告](./performance-reliability.md)。

## 传输与资源

对已经开始组包且声明长度至少 256 KiB 的上传，按原有 256 KiB 合包上限消化已排队的 32–64 KiB 分片。单帧直接处理，预算紧张时跳过额外合包。上游 KWS 仍只收到完整的 MTProto transport 消息。TCP 写操作只注册本次写的取消回调，客户端断开会立即释放 Lane 暂存和写入定时器，即便底层写 Promise 尚未完成。上传方在独占完整解密视图时复用原私有填充区，CTR 双向状态和进位规则延用既有实现。

试验过可调整大小的 ArrayBuffer。它降低了显式复制字节，但本轮 KWS 分片上传的中位吞吐由 232.179 降到 217.097 MiB/s。最终使用既有增长策略，改从减少分片上的 WebCrypto 调用入手。

## 同机结果

Windows、Node.js 24.16.0。每种负载预热后交错跑七轮，验 SHA-256。每格为上轮候选 → 本轮，吞吐、P50/P95、进程 CPU 和内存取未插桩轮，复制次数和字节数取单独的插桩轮。ArrayBuffer 列为进程采样峰值增量。

| 负载 | 线路 | MiB/s | 批次 P50/P95 ms | 进程 CPU ms | ArrayBuffer / 记账 MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 分片上传 | KWS | 240.964 → 297.600 | 8.054/10.165 → 6.361/8.770 | 46 → 62 | 7.877/3.553 → 11.688/4.256 |
| 分片上传 | TCP | 235.115 → 290.014 | 8.122/10.326 → 6.536/8.522 | 63 → 63 | 7.002/3.561 → 15.829/4.263 |
| 1024 KiB 上传 | KWS | 423.984 → 408.463 | 4.714/5.419 → 4.775/5.776 | 31 → 47 | 0/5.501 → 0/5.501 |
| 1024 KiB 上传 | TCP | 409.300 → 410.806 | 4.845/5.683 → 4.928/5.562 | 47 → 63 | 0/5.508 → 0/5.508 |
| 32 Lane 混合 | KWS | 178.042 → 169.993 | 11.251/17.812 → 11.449/18.294 | 125 → 172 | 15.380/11.582 → 7.419/11.582 |
| 32 Lane 混合 | TCP | 154.157 → 164.378 | 10.810/19.558 → 10.035/17.349 | 187 → 141 | 21.305/12.291 → 12.168/12.290 |
| 交互小包 | KWS | 1.198 → 1.227 | 0.088/0.143 → 0.086/0.134 | 0 → 0 | 0/0.001 → 0/0.001 |
| 交互小包 | TCP | 0.931 → 0.962 | 0.116/0.168 → 0.113/0.175 | 0 → 15 | 0.978/0.009 → 0.317/0.009 |

分片上传每批 WebCrypto 从 624 次减到 216 次，显式复制从 2,542 次降到 1,458 次，但总复制字节从 118,273,992 增至 142,742,164。该场景可重复观察到两种传输的收益，代价是复制字节增加和约 0.7 MiB 应用缓冲峰值。32 Lane 的 KWS 和未分片大包 KWS 本轮略慢。

每个首连场景跑 40 轮并校验转发字节。TCP 热启动首次转发 P50/P95 为 3.555/4.441 → 3.525/4.006 ms，KWS 冷启动为 8.580/9.344 → 8.589/9.097 ms，KWS 热启动为 2.710/3.064 → 2.780/3.197 ms。这些毫秒级数据来自本地模拟，真实首连仍需按网络和时段对照。

```powershell
$workloads = '分片媒体上传,1024 KiB 上传,32 Lane 混合传输,交互小包'
node --expose-gc benchmarks/transport.mjs --sizes --concurrent --verify --tcp --tcp-baseline "--only=$workloads" --against-file=dist/hello-follow-up/previous.js
node --expose-gc benchmarks/transport.mjs --sizes --concurrent --verify --copy-stats --tcp --tcp-baseline "--only=$workloads" --against-file=dist/hello-follow-up/previous.js
node benchmarks/startup.mjs --tcp --against-file=dist/hello-follow-up/previous.js
node benchmarks/stability.mjs --seconds=60 --lanes=32 --fragmented-media
```

32 Lane 持续测试内含两条 768 KiB 分片上传与回环下载，分别走 TCP 和 KWS，其余 Lane 传输交互包。在 60.007 秒内完成 29,152 次双向校验，共计 2,921,730,048 字节，期间重建 11 条 Lane。退出后活动 Lane 与应用缓冲均归零。应用缓冲采样峰值为 6,438,784 字节，Node 全进程 RSS 峰值为 169,394,176 字节，进程 CPU 为 4,609 ms。RSS 包含合成客户端、假上游、校验缓冲与 Node 运行时，Cloudflare isolate 内存需另行实测。

## 后台与凭据

后台以独立的代理设置和连接诊断页呈现，适配桌面、390 px 窄屏和系统深色主题。代理链接默认折叠，复制失败时打开并选中链接。代理设置页的授权响应仍包含一份链接，便于手动复制和保持已有管理检查兼容。诊断页的响应不含链接，剪贴板权限关闭。页面从浏览器前进/后退缓存恢复时重新验签，进入该缓存前清除页面内的链接。两页继续采用 `no-store`、登录 Cookie 和 nonce CSP，管理 HTML 增加禁止索引标头。

Chrome 本地验证了表单、复制、剪贴板失败回退、登出、移动布局及手动测量。诊断页加载时产生零个测量请求，用户点击后发出五个同源 HEAD。公开首页与 Bridge 的实现逐段核对一致。浏览器采用合成凭据和本地响应拦截，真实 Telegram 应用启动与网络切换未包含在这项验证中。

## GitHub Actions

例行工作流继续在 Linux 和 Windows 验证 Node、workerd 及单文件包。Linux 额外做分片大包及 32 Lane 的完整性校验。完整性能对照使用手动任务并显式选择基线，覆盖首响应、分片上传、交互小包和并发。标准 GitHub 托管运行器可用于此公开仓库。共享运行器的时间指标用于定位问题，持续性能取同机交错对照。当前工作流已在本地校验，本轮没有远程运行结果。 [GitHub Actions 计费](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

118 项 Node 测试、11 项 workerd 测试和发布包校验通过。Cloudflare 生产、真实 Telegram 客户端及中国大陆运营商验收状态见[实网测试步骤](./network-acceptance.md)。
