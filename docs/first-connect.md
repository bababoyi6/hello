# 首次连接等待改进

2026-12-04。对照上轮单文件 `2351b05221c08016cbfe790a2ee01e9ee529a6f6e5a989d5efc0aac684112e77`。本机对照副本和结果位于 `dist/hello-first-connect/`。

## 发现与修复

旧版在 WebSocket 打开后撤掉 Bridge 的启动计时。Worker 会先返还流量额度，这时 Telegram 可能还没收到任何上游数据。如果首个业务流超时而只收到流关闭，或关闭通知在网络切换时丢失，客户端缺少及时的明确失败信号。

- 从 Bridge 接受客户端接入起，初始化等待由 30 秒缩短到 12 秒。首次 WebSocket 握手由 8 秒缩短到 5.5 秒。已收到过业务下行的会话仍保留 8 秒握手期限。
- 客户端通过 Bridge 发出超出 64 字节头后的数据时，加入 11 秒兜底。握手和流量额度都不会让计时提前结束。Worker 的业务响应期限从完整首包写出后开始，默认从 8 秒降到 5 秒。近期能够稳定回包但偏慢的线路可获得最多 8 秒。
- 只有最后一条初始业务连接失败且会话还没收到过下行时，Bridge 才发送现有协议规定的整体失败信号。已收到下行的连接可继续空闲，故障兄弟 Lane 独立清理。没有重放用户数据，也没有发送探测流量。 [Telegram WEB 代理协议](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md)
- 普通 DC 的 TCP 拨号卡住 400 ms 时允许受限地启动 KWS。KWS 两个端点共享 4.2 秒预算，常规并行时后备第 650 ms 启动，即使无法并行也会在共同期限内结束。快速 TCP 仍不会触发备用；拨号数仅消耗现有备用配额。

## 后台和隐私

`/admin` 保留打开 Telegram 和复制链接。**连接检查**只显示本机是否能访问站点，以及本站实例是否记录过 Telegram 回应。专业数据在折叠的 **详细记录** 里。手动检查改为一次同源请求，页面打开时不发检测请求。后台和通过鉴权的 Bridge 均声明禁止索引，继续使用 CSP、no-store 和原有域名绑定鉴权。Nginx 首页保持原样。

## 验证方法

```powershell
node benchmarks/startup.mjs --tcp --against-file=dist/hello-first-connect/previous.js
node benchmarks/startup.mjs --recovery --against-file=dist/hello-first-connect/previous.js
node benchmarks/stability.mjs --seconds=120 --lanes=32 --fragmented-media
```

首次连接对照在本机运行真实 Bridge 脚本和 Worker，替换远端网络为可控的故障与延迟。普通 TCP 迟滞和 KWS 握手后静默是两个独立用例。GitHub 手动基准在支持 TCP 的基线下执行这两个对照，日常回归保留可快速执行的期限、隔离与回收测试。公网、真实 Telegram 客户端及大陆线路尚未测试。

### 对照结果

| 故障或场景 | 上轮 | 本轮 |
| --- | ---: | ---: |
| TCP 一直拨不通，KWS 需 200 ms，首次成功转发 P50 / 最大值 | 972 / 976 ms | 615 / 620 ms |
| KWS 握手成功但不回应，从写出首包到流关闭 P50 / 最大值 | 8.014 / 8.015 秒 | 5.012 / 5.013 秒 |
| KWS 静默时末条 Lane 关闭，Bridge 通知整个首连失败 | 0 / 3 | 3 / 3 |
| 正常 TCP 冷启动首次转发 P50 / P95 | 8.580 / 9.222 ms | 8.788 / 9.218 ms |
| 正常 KWS 冷启动首次转发 P50 / P95 | 8.059 / 8.589 ms | 8.276 / 8.798 ms |

故障每版三轮，正常启动每版四十轮。TCP 卡住的三轮里只启动一个 KWS 备用，迟滞 TCP 均关闭，KWS 转发字节全部验证通过。收益集中在故障等待和恢复，本地正常网络模拟的差异较小。

后台在 Chrome 桌面和 390 px 移动视口验证，连接检查和详细记录分别核对。页面初始没有检测请求，点击只发出一个同源 HEAD。故障测试保留正常空闲及已经有业务回包的并行连接。

最终通过 126 项 Node 测试、11 项 workerd 测试、定向分片与并发字节校验以及单文件发布包检查。候选并行运行 32 条 Lane 共 120.053 秒，检查 59,360 次双向传输，验证 5,949,296,640 字节，重建 23 条 Lane，退出时活动连接和缓冲记账均为 0。GitHub 工作流和脚本通过本地语法检查，本轮没有远程运行或生产部署。

## 补充验证：发送队列拥塞

对照单文件 `57263ce5d6264fb34580d1608764d0b6c7e7db58389382717ec5e3590af61544`。首份业务字节进入 Bridge 队列后，5.5 秒内若仍无法发送就结束该 Lane，最后一条初始 Lane 失败时通知客户端。只收到 64 字节初始化头的空闲连接不启动该计时。业务字节进入 WebSocket 后另计 11 秒等回包。测试覆盖续签未完成、队列压缩、发送拒绝、恢复后只发送一次和健康邻路继续工作。

| 可控时钟场景 | 上轮 | 当前 |
| --- | --- | --- |
| 首份业务数据堵在浏览器队列，服务端没有先通知关闭 | 30.070 秒关闭单流，未报告首连失败 | 5.500 秒内结束并报告失败，业务包未发送 |
| 已连线路的原生缓冲每 16 秒减少，但暂时装不下下一帧 | 30.070 秒关闭 | 48 秒后恢复，待发帧只发送一次 |

Bridge 和 Worker 依据原生发送缓冲下降判断排队进度。已经建立的连接只有持续无进展才会达到拥塞期限，首连阶段仍使用固定兜底。缓冲下降表明 WebSocket 的待发数据减少，首连成功要等到业务下行。 [WebSocket bufferedAmount 标准](https://websockets.spec.whatwg.org/#dom-websocket-bufferedamount)

有节流的持续下载校验通过，两版 TCP/KWS 均约 8 MiB/s，应用缓冲峰值相同。正常首连每版交错 40 轮，TCP/KWS 冷、热启动的首次转发 P50 变化均小于 0.15 ms。最终通过 134 项 Node、11 项 workerd 测试和单文件校验。本地对照脚本及原始结果位于 `dist/hello-congestion/`。公网与真实客户端未参与该对照。

## GitHub Actions 复核

在 `bababoyi6/nihao` 的独立分支 `codex/hello-ci-20261204` 测试最新候选。Ubuntu 和 Windows 各通过 134 项 Node、11 项 workerd 测试及发布包校验，Ubuntu 另通过 TCP/KWS 分片上传与 32 条并发 Lane 的字节完整性校验。测试快照提交为 `54c8ca07ffcfbedbc42fd959e44e1d52492a8159`，远程 `main` 经核对仍为原提交。 [GitHub Actions 日志](https://github.com/bababoyi6/nihao/actions/runs/47301633155)
