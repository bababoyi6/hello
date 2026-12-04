# 中国大陆网络验收

截至 2026-12-04，本轮运行了 Node 模拟、workerd 和本地 TCP 回环测试。Cloudflare 公网运行、真实 Telegram 客户端和中国大陆运营商测试尚无本轮样本。

## 准备同条件的对照

1. 在隔离的测试环境分别使用已核验的审计基线与候选 JS。使用同一兼容性日期、放置策略、权限和测试时段。为每个测试域设置合成测试 `p`，避免在命令参数、终端输出或结果中填写真实密码或代理链接。
2. 在实际使用的电信、联通和移动线路分别运行，区分家庭宽带、4G/5G、Wi-Fi 切移动网络，以及晚高峰和非高峰。只保存城市级别及网络类型。可检查测试域的 `/cdn-cgi/trace`，仅提取 `loc` 和 `colo`。`colo` 描述此次接入，Worker 执行位置和 Telegram DC 仍需单列。 [Cloudflare 接入诊断](https://developers.cloudflare.com/support/troubleshooting/general-troubleshooting/geographic-traffic-routing/)
3. 从同一设备交错测试两版。控制 TCP/KWS 的专项测试可另制仅 KWS 的测试构建，将测试副本的默认 Worker 改为 `createWorker(dialKWS)`。普通 DC 的 TCP 优先构建可能回退到 KWS，按管理页内同一实例的拨号和首响应计数辅助解释结果。缺少对应实例样本时，实际传输类型标记为未知。

## 首连与故障

```powershell
node experiments/probe-pages.mjs "$env:TEMP\hello-test-p.txt" --dcs=1,2,3,4,5 --media --paired --rounds=10 --network=电信宽带晚高峰 https://audit.example.com https://candidate.example.com
```

测试工具验证每个 DC 的合成 `req_pq_multi` 是否收到 nonce 匹配的 `resPQ`。结果包含 Bridge 下载、WebSocket Upgrade、上传到第一批下行、完整握手、命中的入口及失败分类。百分位数只统计成功样本，同看每个 DC 和线路类别的失败数。探针由操作者显式运行，没有 Telegram 账号依赖。它覆盖首连，客户端登录后的消息、媒体和长连接需要实机验证。 [Telegram MTProto schema](https://core.telegram.org/schema/mtproto)

## 实机传输和长连接

| 任务 | 记录 |
| --- | --- |
| 冷启动与热启动 | 记录平台及版本、测试域、网络、时段、是否新实例。分别记录开始启用代理到首条消息往返，以及诊断页样本是否可见。 |
| 媒体下载和上传 | 使用相同大小的测试文件，交替测两版。每轮记录实际字节数、起止时间、停顿和失败。用字节数除以实际耗时，另记下载和上传。 |
| 长连接 | 正常闲置后重发消息，并持续运行至少 60 分钟。记录首次失败、重连时间、重复失败次数、健康 Lane 是否受影响。 |
| 网络切换 | Wi-Fi 与蜂窝双向切换，记录切换起点、首条成功消息和首笔恢复的媒体传输。回到原网络后重复一次。 |
| DNS / TLS 故障 | 记录首个失败阶段和所见错误类别。可用合成域名或隔离的测试设备模拟，避免影响生产客户端。 |

每轮应记录版本、网络、日期和时段、设备、成功与失败数、P50/P95、已知 DC 和传输类型。按运营商、网络和版本比较。生产发布前核对真实测得的成功率、尾部延迟和恢复时间，再判断已观察到的收益是否足以推广。
