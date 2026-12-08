# Hello 优化续作验收

正式基线是 `d002c5f` 的 76,956 字节单行文件。下文 Bridge 与传输数据使用续作期间测量的 70,351 字节候选，SHA-256 为 `f33f8dbc34f74340259995dcaf0a78e3447f069197d6311e9b34e63c480a383f`。 [固定基线](https://github.com/bababoyi6/hello/blob/d002c5faa5497578bfdce2b41adb7b6e0d0ecfa0/release/telegram_webproxy.js)

[本次分发文件](../release/telegram_webproxy.js) 共 70,414 字节，比 V0 小 8.50%。SHA-256 为 `bf7a40de089f0b69cc8bc1cd37cb23a6afed61d507494ee51d94f1fc81e846f9`。合并前，TCP 上行去掉了只供 KWS 使用的分包位置数组，保留原有包校验、128 包批次上限及写入顺序。新增用例核对 129 包的批次边界和完整字节。最终单行文件通过 141 项 Node 和 11 项 workerd 测试。该改动减少了 TCP 上行的数组分配，未另做吞吐测速。

## 本轮保留的改动

- Bridge 累计 WebSocket 已发送字节，作为原生待发队列的保守上界。轻载时只读消息涉及的 Lane，接近 32 MiB 总额上限时先精确刷新所有 Lane。遇到无效的 `bufferedAmount` 则回到逐条消息刷新。单 Lane、总队列、帧数及背压限制保留。 [WebSocket 规范](https://websockets.spec.whatwg.org/#dom-websocket-bufferedamount)
- 回退握手按协议流式读取 8 字节 WELCOME。超长响应触发取消，截断响应退出初始化。Worker 取消管理请求体时立即释放 reader 锁，响应不等待底层取消完成。回归覆盖分段抵达、截断、超长及尚未完成的取消。 [Fetch 响应流](https://developer.mozilla.org/en-US/docs/Web/API/Response/body) · [流读取器](https://streams.spec.whatwg.org/#default-reader-release-lock)
- 路由样本环在首次记录时分配。上一轮相同源码的留存结果减少 12,800 字节，常用路由开始记录后仍会分配对应样本环。连接头解析复用一个 `DataView`，禁止前缀表复用模块常量。继续使用既有 AES-CTR、随机头生成和协议字段。
- 选择性静态缩写仅更改模块内局部标识符。构建逐字还原 13 项关键传输声明，包含 `Lane`、`PacketAssembly`、`TCPPeer`、CTR 和帧编解码。导入、导出、Cloudflare 绑定、原后台准备流程和两段内嵌脚本仍经过回归。发布件无需新增运行时依赖。

## 性能与上一轮候选

从上轮已取消的 GitHub 任务取回完整首连、传输记录，内存矩阵只保存了部分结果。65,406 字节的 V1 在托管 Ubuntu 的 32 Lane 混合场景中，KWS 和 TCP 吞吐分别约 +0.2% 和 +0.5%。1 KiB TCP 下载的 15 对样本，吞吐变化中位数为 −6.17%，配对重采样的 95% 区间为 [−15.21%, −0.85%]，V0 同文件对照为 −2.08%，区间 [−8.67%, +0.99%]。V1 的 P95 从 0.685 ms 变为 0.782 ms。先前 Windows 定向复测的方向不同，短包影响仍有不确定性，本轮候选采用保护传输声明的静态方案。完整缩写在 Ubuntu WSL 等工作量对照的峰值 RSS 增加约 10.7% 和 12.1%，两侧 GC 后的 ArrayBuffer 留存一致，该方案淘汰。 [上轮详细审计](./deep-optimization.md) · [已保存的托管原始数据](https://github.com/bababoyi6/hello/actions/runs/48081047319/artifacts/16175599512)

本机用两份真实发布文件返回的 Bridge 脚本执行 10,240 次排队和转发。轻载模拟端在每次发送后保持原生待发队列为零，表中耗时为七轮交错的中位数。

| 活动 Lane | 每条消息读取 `bufferedAmount` | 调度耗时 V0 → 候选 |
| ---: | ---: | ---: |
| 1 | 3 → 2 | 15.01 → 13.25 ms |
| 32 | 34 → 2 | 55.20 → 13.37 ms |
| 128 | 130 → 2 | 182.89 → 13.00 ms |

getter 调用数是这项优化的直接收益，跨 VM 的耗时只反映该模拟中的 Bridge 调度。浏览器真实流量和 Cloudflare 公网无需作为本轮交付条件。源码混淆与网络可达性分别由代码和实际网络路径决定，部署入口、TLS 和现有代理链接的协议保持兼容。

GitHub 托管 Ubuntu 复现了相同的调用次数，128 Lane 耗时为 145.18 → 12.07 ms。以下为同一托管作业中的 11 轮合成传输中位数。每组都逐字节核对载荷，并独立运行 V0 同文件对照。

| 场景 | 吞吐 V0 → 候选（MiB/s） | 批次 P95（ms） | V0 同文件吞吐变化 |
| --- | ---: | ---: | ---: |
| 1 KiB 下载 / KWS | 26.69 → 27.48 | 0.740 → 0.747 | −5.3% |
| 1 KiB 下载 / TCP | 32.15 → 33.17 | 0.832 → 0.831 | +5.4% |
| 分片上传 / KWS | 194.25 → 189.12 | 12.626 → 12.635 | +3.1% |
| 分片上传 / TCP | 195.11 → 185.75 | 12.713 → 12.994 | −1.0% |
| 32 Lane 混合 / KWS | 223.02 → 220.29 | 15.440 → 15.534 | −0.4% |
| 32 Lane 混合 / TCP | 202.91 → 205.88 | 15.846 → 15.555 | −1.7% |

本机首轮 32 Lane KWS 出现的约 21% 下降，在托管对照中未重现。托管 TCP 分片吞吐低约 4.8%，V0 同文件对照低约 1.0%，本机同项反而高约 1.1%。这个差异仍未定。托管快速首连的 KWS / TCP 冷 P50 分别为 8.261 → 8.213 ms 和 8.252 → 8.005 ms。基于这些样本，持续吞吐、首连和整个进程 CPU 暂无稳定提升证据。可确认的速度收益在轻载 Bridge 的队列调度环节。 [托管测量](https://github.com/bababoyi6/hello/actions/runs/48086233154/job/147547373073)

## 验证范围与风险

Windows 本机的候选独立回归通过 140 项 Node、11 项 workerd。托管 Windows、Ubuntu 各对可读源及独立单行候选通过相同的 140 项 Node、11 项 workerd，并复现候选 SHA-256。托管两侧也通过了本地双服务票据验证。 [Windows 托管作业](https://github.com/bababoyi6/hello/actions/runs/48086233154/job/147547372617) · [Ubuntu 托管作业](https://github.com/bababoyi6/hello/actions/runs/48086233154/job/147547373073)

密码派生、签名、Cookie、Origin、CSP、跨 isolate 票据及实例内撤销边界沿用既有实现。平台请求日志仍可能保留含 capability 的 URL。本轮使用源码、模拟及本地运行时，公网、真实客户端与生产 isolate 内存没有实测。

## 构建、更新与回滚

```powershell
npm ci
node scripts/build-source.mjs --check
node scripts/build-release.mjs --check
node scripts/test-release.mjs
```

更新时复制[整份单行文件](../release/telegram_webproxy.js)，保持原 `p` 和自定义域名。回滚可在 Cloudflare 的 **Deployments** 选择前一版本，或重新复制固定基线文件。 [Cloudflare 版本回滚](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
