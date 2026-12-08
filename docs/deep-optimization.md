# Hello 深度优化验收

本轮固定 `bababoyi6/hello` 的公开 `main` 提交 `d002c5faa5497578bfdce2b41adb7b6e0d0ecfa0`。V0 是该提交的 `release/telegram_webproxy.js`，共 76,956 字节，Git blob 为 `73322927035682c8f52acb449d5641ece2d1fb04`，SHA-256 为 `6b7f6a85b900cccc6aaef11e2b00f29113f89c90b7412af5ab8f8de2a250d416`。远端文件元数据与本地文件一致。实验在独立本地分支 `codex/hello-deep-optimization` 进行。 [固定提交](https://github.com/bababoyi6/hello/tree/d002c5faa5497578bfdce2b41adb7b6e0d0ecfa0) · [V0 分发件](https://github.com/bababoyi6/hello/blob/d002c5faa5497578bfdce2b41adb7b6e0d0ecfa0/release/telegram_webproxy.js)

本地分支更新了构建工具、发布校验和性能验收脚本。正式发布件使用 V0 的原始字节。源码候选及两份可分开应用的补丁保留在实验目录。各候选的体积、功能及资源结果如下。

## 源码与历史审查

| 区域 | 当前实现、待解决的问题和本轮选择 |
| --- | --- |
| `worker.js`、`bridge.js` | 快速票据让正常首连省去一次 session POST。Bridge 的首个业务期限覆盖 TCP 后备和 KWS 最长响应窗口。配置初始化在同一 isolate 内合并 Web Crypto 请求。缩短任何一层定时器前，要同时验证业务回包和健康兄弟 Lane。候选均保留已有期限和退避规则，连接头仍只向选中的上游写入一次。 |
| `Lane`、`relay-primitives.js` | 接收入站帧、按信用上传下载、对应用缓冲记账。TCP BYOB 按信用和上一轮实际结果调节。KWS 保留消息边界。信用、临时加密缓冲、上传聚合和运行时原生待发队列对峰值的影响不同。上轮已有小包聚合和有界分片分配。保留既有传输控制流。 |
| `transport-crypto.js` | 普通、媒体、正向、反向各自拥有 CTR 状态。已有原地复用安全填充和计数器回卷测试。`readHead` 可复用同一个 `DataView`，禁用前缀表可移至模块作用域。保留 AES 算法、随机头验证、密钥向量和线上帧格式。 |
| `route-history.js` | 默认模块会创建 20 个 KWS 端点和 5 个 TCP 路径，每路径各两个历史对象。样本环从第一次记录起才有业务用途。延迟建立 50 个环可推迟 12,800 字节的元素存储，以及相应视图、缓冲包装对象。候选保留环容量、采样时效、EWMA 和路由选择。 |
| `admin-ui.js`、请求处理 | 两个内嵌浏览器脚本已经独立打包。后台表单锁定请求体 reader，同步等待取消会拖住响应，原实现异步取消后仍持有锁。源码候选显式释放锁，并新增取消回调尚未完成时的回归。 |
| 构建及测量 | 上轮编译候选在局部内存指标出现差异，补测固定为 32 Lane。早期脚本会重复复制收齐的片段，修正后 RSS 差异仍有出现。此前还淘汰了可调整大小的 `ArrayBuffer`、部分 CryptoKey 缓存及激进 Worker 压缩。保留历史结果，用当前正式单行版本作为全部新比较的对照。 |

历史取舍见 [首次连接](./first-connect.md)、[性能与可靠性](./performance-reliability.md)、[分片候选回顾](./performance-follow-up.md)、[优化审计](./optimization-audit.md) 和 [上轮单行发布实验](./release-performance.md)。

## 编译选择与参考资料

| 配置 | 工具及主要变量 |
| --- | --- |
| V0 | Worker 仅格式压缩。Terser 与 Acorn 独立构建浏览器脚本，保护 CSS、HTML 模板的字符串值和真实物理单行。 |
| V1 | Terser 保留函数、类及模块顶层名称，只缩写局部绑定。 |
| V2 | Terser 缩写部分顶层和局部绑定，保留热点类和帧、CTR、队列相关函数内出现的标识符。属性名保持原样。 |
| V3 | esbuild 独立编译 Worker。`keepNames` 保留函数、类名称时会引入命名辅助代码。原测试发现旧版 Dashboard 准备过程依赖的 `dashboardSeed` 标识符被更名，候选在功能门槛淘汰。 |
| V4 | SWC 独立编译 Worker，禁用结构压缩，保留函数、类名称和明确的兼容绑定。 |
| V5 | V2 加 Terser 的静态死代码消除，默认压缩选项关闭。 |
| Full | 上轮完整的 Worker 标识符缩写，只用于复现历史内存信号。 |
| Source | V0 编译配置加两个独立的源码补丁，分别针对首连分配和 reader 清理。 |

| 配置 | 字节数 | 变化 | Windows / Ubuntu 独立发布件回归 | SHA-256 |
| --- | ---: | ---: | --- | --- |
| V0 | 76,956 | 0 | 各 135 Node + 11 workerd | `6b7f6a85b900cccc6aaef11e2b00f29113f89c90b7412af5ab8f8de2a250d416` |
| V1 | 65,406 | −15.01% | 各 135 + 11 | `0d78ef07cd68298a83b68c571f6abf2b474901c490e238f7cd28af8ad6f53faa` |
| V2 | 69,735 | −9.38% | 各 135 + 11 | `b68b6e29bb8641a4a220cc0848a93980ba346523434d7d35ce524b344a7adcfc` |
| V3 | 61,308 | −20.33% | Windows 134 / 135，后续 workerd 和 Ubuntu 跳过 | `68cca63a63244569e2aa9896e17087681f55c0d53af8e67cd9c34b2344d0fe53` |
| V4 | 61,938 | −19.52% | 各 135 + 11 | `2bc4af114ba0df17618c395de137d8d4683f69f76584899120940de06585a375` |
| V5 | 69,615 | −9.54% | 各 135 + 11 | `682359318c5956d2980e061152ed7f4b66615c11c9d3d8e95299aab117c0dd59` |
| Full | 59,240 | −23.02% | 各 135 + 11 | `2473109bffd8454664adaf76674e2d55821debb967e856ea9ed969ba8b947138` |
| Source | 77,046 | +0.12% | 各 136 + 11 | `3a17f43f8ba392258078488f4f2146e8aa51976e123e851fdca1527940543a74` |

另按 AST 统计 Worker 的变量声明、函数和类名称及参数绑定。V0 与 V1 各有 891 个绑定位置，长度不超过两个字符的绑定从 33 个增至 706 个，长度至少八个字符的绑定从 252 个减至 138 个。V2 和 V5 各有 367 个短绑定，V4 有 792 个，Full 有 889 个。这量化了不同策略对名称的覆盖范围。嵌入的两个浏览器脚本各配置使用相同的独立压缩流程。

- Terser 能分别控制作用域改名、语法转换和属性改名。esbuild 可拆分 `minifyWhitespace`、`minifyIdentifiers`、`minifySyntax`，保名时有额外运行时代码。SWC 可以关闭 `compress` 并固定保留名。Acorn 用于检查 ESM、模板、注释和嵌入脚本边界。 [Terser](https://terser.org/docs/options/) · [esbuild](https://esbuild.github.io/api/) · [SWC](https://swc.rs/docs/configuration/minification) · [Acorn](https://github.com/acornjs/acorn/tree/master/acorn)
- Closure `ADVANCED` 需要维护外部接口声明并防止属性被重写。JavaScript Obfuscator 提供运行时字符串表、控制流转换和反调试选项，带来执行及维护成本。现有候选限定静态缩写和单独编译浏览器脚本。公开 GPL 源码可用于理解生成文件。 [Closure Compiler](https://developers.google.com/closure/compiler/docs/api-tutorial3) · [JavaScript Obfuscator](https://github.com/javascript-obfuscator/javascript-obfuscator)
- CFNext 和 edgetunnel 展示直接分发 Worker 的做法，cfnew 的精简版本有打包与 SHA-256 校验。Cloudflare-vless-trojan 提供单 Worker 文件，但其传输协议及产物表现无法作为 Telegram 兼容或资源开销的证据。Workers SDK 与 workerd 用于本地真实运行时的功能回归。 [CFNext](https://github.com/PAICNI/CFNext) · [edgetunnel](https://github.com/cmliu/edgetunnel/blob/main/_worker.js) · [cfnew 打包](https://github.com/byJoey/cfnew/blob/core-only/scripts/package-release.py) · [Cloudflare-vless-trojan](https://github.com/yonggekkk/Cloudflare-vless-trojan) · [Workers SDK](https://github.com/cloudflare/workers-sdk) · [workerd](https://github.com/cloudflare/workerd)
- Windows 和 Ubuntu 可运行相同的发布件测试。Node 进程用到的 RSS 包含 JS 堆、代码页和原生分配。`external` 包含 V8 跟踪的外部内存，`arrayBuffers` 是其中一部分，两者不能相加。GC 的代数和时点改变瞬时峰值。Node 合成对端的 RSS 与生产 Workers 单 isolate 的内存计账口径不同。 [V8 Orinoco](https://v8.dev/blog/trash-talk) · [Node 内存指标](https://nodejs.org/api/process.html#processmemoryusage) · [Workers 内存限制](https://developers.cloudflare.com/workers/platform/limits/#memory)

## 独立进程内存与 CPU

Windows Node 24.16.0，V8 `13.6.233.17-node.49`。每种配置按 V0、候选、候选、V0 运行，四个独立进程各做 120 轮、3,840 笔双向事务，逐字节核对 384,860,160 字节并轮替一条 Lane。V0 自对照以相同进程和负载协议运行。表格为相对配对 V0 的变化，顺序分别为 V0 先跑和候选先跑。每个进程的 CPU 时间除以相同字节数，在此与总 CPU 的相对变化相同。

| 配置 | 进程峰值 RSS | 采样峰值 ArrayBuffer | 采样峰值 JS heap | 单位流量进程 CPU | GC 后 ArrayBuffer |
| --- | --- | --- | --- | --- | ---: |
| V0 自对照 | +1.69% / +6.56% | −0.81% / −1.20% | −0.06% / +1.81% | +42.79% / −24.74% | 52,903 B |
| V1 | −2.21% / −1.85% | −0.43% / −18.38% | −0.07% / +0.36% | +2.28% / +14.99% | 52,903 B |
| V2 | +29.79% / +15.25% | +89.85% / 0.00% | +16.91% / +0.54% | −14.36% / −19.32% | 52,903 B |
| V4 | −0.81% / +29.35% | −15.01% / +58.78% | −2.07% / +14.78% | −3.36% / +28.01% | 52,903 B |
| V5 | +1.64% / +24.58% | +2.03% / +63.02% | −1.56% / +16.86% | −6.83% / +51.40% | 52,903 B |
| Full | −1.02% / +13.71% | −15.01% / +36.50% | −3.05% / +13.31% | −18.15% / −17.03% | 52,903 B |
| Source | −0.82% / +0.62% | +2.46% / +0.77% | −0.21% / +2.78% | −11.68% / −1.37% | 40,103 B |

每次退出前在关闭 Lane 后丢弃夹具引用，再收集两次 GC，避免把夹具最后一轮仍可达的缓冲计作留存。所有配置的最终活动 Lane 和应用缓冲都归零。Full 的峰值增幅只在一个方向出现，GC 后保留量与 V0 完全相同。V2 在两次配对中的进程峰值都超过验收线。源候选少 12,800 字节留存与 50 个未建立的历史环完全一致，RSS 变化落在自对照波动内。这组读数没有发现名称缩写引起的持续 ArrayBuffer 留存。要区分瞬时分配、GC 调度和 JIT 对峰值的贡献，还需要分配采样和单 Worker 运行时指标。

用 V8 的 `--trace-gc-nvp`、`--trace-opt`、`--trace-deopt` 另跑四个进程，各逐字节核对 513,146,880 字节。此轮追踪包含合成上游、客户端、Worker 及 Node 运行时。

| 顺序 | 进程峰值 RSS | `gc=s` / `gc=mc` 事件 | 完成优化 / bailout | GC 后 ArrayBuffer |
| --- | ---: | ---: | ---: | ---: |
| V0 | 122,793,984 B | 5 / 220 | 78 / 22 | 52,903 B |
| Full | 123,801,600 B | 6 / 218 | 77 / 14 | 52,903 B |
| Full | 134,873,088 B | 6 / 234 | 77 / 14 | 52,903 B |
| V0 | 121,143,296 B | 5 / 211 | 76 / 15 | 52,903 B |

两次 V8 追踪的 Full 优化事件和 bailout 数相同，配对峰值 RSS 分别为 +0.82% 和 +11.33%。追踪显示过程峰值与持续留存的表现不同，单凭优化、回退和 GC 事件总数无法定位峰值由哪段代码或哪类原生分配触发。上一轮 Linux 的数量级值得持续关注，Workerd 生产 isolate 的外部内存和原生队列仍需单独量测。

Ubuntu WSL 按上一轮相同规模复测，每进程 1,280 轮、40,960 笔事务，逐字节核对 4,105,175,040 字节。Full 两种顺序的进程峰值 RSS 分别为 153,313,280 → 169,693,184 字节和 148,754,432 → 166,785,024 字节，增加约 10.7% 和 12.1%。对应单位流量进程 CPU 分别降低约 5.5% 和 13.1%。两侧 GC 后均为 52,903 字节 ArrayBuffer，退出时活动 Lane 和应用缓冲均归零。V0 的两次同文件配对峰值差约 2.6% 和 5.5%。这个复测在 Linux 上重现了历史缩写版的峰值增幅，并缩小了原因范围。工作初期的夹具复制修正和本轮 GC 后的读数均不足以把瞬态增长归因到某个 V8 子系统。

## 传输与首连性能

筛选在 Windows 上对六个负载分别做七轮交错，测试 KWS 和 TCP。短批次的 CPU 采样经常处在系统计时粒度，部分样本为零，表中避免用这类短测计算单位流量 CPU 的百分比。吞吐为 MiB/s，延迟为毫秒，下面列出 Source 和功能最接近验收的局部缩写配置 V1。每格是同一组对照中的 V0 → 候选。

| 负载 | 路径 | V1 吞吐 | V1 P95 / P99 | Source 吞吐 | Source P95 / P99 |
| --- | --- | ---: | --- | ---: | --- |
| 交互小包 | KWS | 1.186 → 1.220 | 0.136 / 0.199 → 0.137 / 0.235 | 1.164 → 1.206 | 0.155 / 0.227 → 0.128 / 0.244 |
| 交互小包 | TCP | 0.950 → 0.966 | 0.166 / 0.246 → 0.151 / 0.255 | 0.922 → 0.953 | 0.187 / 0.280 → 0.172 / 0.253 |
| 1 KiB 下载 | KWS | 36.479 → 35.523 | 0.317 / 0.317 → 0.357 / 0.357 | 25.613 → 25.569 | 0.523 / 0.523 → 0.464 / 0.464 |
| 1 KiB 下载 | TCP | 44.468 → 43.349 | 0.380 / 0.380 → 0.332 / 0.332 | 34.730 → 38.344 | 0.515 / 0.515 → 0.493 / 0.493 |
| 持续下载 | KWS | 349.942 → 341.751 | 4.563 / 4.563 → 5.398 / 5.398 | 324.642 → 329.730 | 5.875 / 5.875 → 4.808 / 4.808 |
| 持续下载 | TCP | 383.435 → 451.148 | 5.962 / 5.962 → 2.994 / 2.994 | 327.065 → 391.543 | 6.819 / 6.819 → 3.872 / 3.872 |
| 持续上传 | KWS | 703.984 → 709.959 | 3.573 / 3.573 → 3.516 / 3.516 | 633.519 → 624.734 | 4.424 / 4.424 → 4.365 / 4.365 |
| 持续上传 | TCP | 679.443 → 687.465 | 3.552 / 3.552 → 3.663 / 3.663 | 623.018 → 615.875 | 4.508 / 4.508 → 4.282 / 4.282 |
| 分片媒体上传 | KWS | 290.292 → 277.950 | 8.281 / 8.281 → 8.148 / 8.148 | 267.216 → 271.713 | 9.444 / 9.444 → 8.520 / 8.520 |
| 分片媒体上传 | TCP | 284.521 → 279.574 | 7.706 / 7.706 → 7.929 / 7.929 | 266.659 → 264.036 | 8.763 / 8.763 → 9.015 / 9.015 |
| 32 Lane 混合 | KWS | 174.163 → 169.870 | 18.108 / 20.041 → 18.765 / 20.762 | 161.458 → 158.952 | 19.878 / 22.847 → 19.961 / 22.493 |
| 32 Lane 混合 | TCP | 157.215 → 153.993 | 20.068 / 21.015 → 18.706 / 20.425 | 148.486 → 144.930 | 20.344 / 22.006 → 20.978 / 22.852 |

同文件对照的 TCP 持续下载吞吐变化为 −8.52%，P95 变化为 +52.50%。32 Lane 混合的 TCP 吞吐变化为 +6.09%。这些误差超过吞吐 −1% 和尾延迟 +2% 的目标。七轮筛选数据未确立实际传输速度的提升。每轮完整数据的校验通过。已在 V0 自对照另外跑过 16 个负载，包括慢速客户端和非对齐下载。

下面是每侧 100 次交错首连复测。模块加载单独记时，表格从发送 Bridge 请求开始，到首批业务数据经过 Bridge 转发为止。八并行 Bridge 行是八份文档全部返回的时间。单位为毫秒。

| 场景 | V0 自对照 P50 / P95 / P99 | V1 对照 P50 / P95 / P99 | Source 对照 P50 / P95 / P99 |
| --- | --- | --- | --- |
| KWS 冷首转发 | 8.443 / 11.149 / 13.583 → 8.948 / 11.084 / 16.412 | 8.482 / 10.132 / 12.415 → 8.370 / 10.364 / 12.001 | 8.139 / 9.730 / 11.140 → 8.354 / 10.037 / 12.457 |
| KWS 热首转发 | 2.802 / 3.739 / 4.236 → 2.746 / 3.782 / 4.343 | 2.340 / 2.847 / 3.061 → 2.344 / 3.027 / 7.094 | 2.333 / 2.949 / 3.562 → 2.320 / 2.824 / 3.288 |
| KWS 主线路失败 | 8.902 / 12.841 / 15.110 → 9.019 / 11.334 / 12.258 | 8.219 / 9.729 / 12.679 → 8.061 / 9.653 / 13.930 | 8.271 / 9.267 / 12.792 → 8.240 / 9.227 / 10.121 |
| 冷实例八并行 Bridge | 4.937 / 6.063 / 6.518 → 4.887 / 6.972 / 11.010 | 4.667 / 5.737 / 7.613 → 4.754 / 5.576 / 7.111 | 4.743 / 5.621 / 7.752 → 4.769 / 5.528 / 9.094 |
| TCP 冷首转发 | 8.989 / 10.904 / 12.687 → 9.064 / 11.681 / 16.914 | 8.777 / 10.009 / 16.260 → 8.570 / 9.879 / 15.314 | 8.782 / 11.190 / 16.967 → 8.816 / 10.192 / 15.978 |
| TCP 热首转发 | 2.641 / 3.225 / 4.634 → 2.661 / 3.432 / 10.366 | 2.655 / 3.906 / 11.237 → 2.545 / 3.671 / 4.218 | 2.556 / 3.470 / 4.540 → 2.601 / 3.436 / 9.310 |
| TCP 失败切到 KWS | 9.320 / 11.981 / 21.628 → 9.291 / 12.050 / 40.832 | 9.077 / 10.463 / 17.324 → 8.848 / 10.159 / 14.329 | 8.971 / 10.354 / 15.014 → 9.009 / 10.708 / 18.301 |

100 轮中每个场景的首连均成功。V1 和 Source 的正常首连 P50 变化处在亚毫秒量级，V0 自对照的部分 P99 变动超过一倍。故障注入每侧另做三次，TCP 拨号挂起后由 KWS 成功转发，V0 与 Source 中位数分别为 620.632 和 623.128 ms。KWS 握手后没有业务回包时，完整首包写出到关闭的中位数分别为 5,005.594 和 5,008.632 ms。TCP 迟到连接均已关闭，KWS 静默均向首连 Bridge 报告了失败。

本机 Windows 的真实 workerd 另做三组交错实验，每组 20 对独立运行时进程，每进程请求一次冷 Bridge 和八次热 Bridge。冷、热均验证返回正常票据 HTML，使用合成旧配置向量。启动列包括 Miniflare 与 workerd 进程初始化。以下为 P50 / P95 毫秒。

| 配置 | 本地运行时启动 | 冷 Bridge | 热 Bridge |
| --- | --- | --- | --- |
| V0 自对照 | 336.946 / 369.558 → 340.597 / 363.798 | 5.243 / 8.680 → 5.661 / 7.055 | 1.296 / 2.483 → 1.229 / 2.129 |
| V1 | 353.120 / 373.196 → 353.634 / 373.987 | 5.226 / 7.639 → 5.544 / 6.808 | 1.355 / 2.620 → 1.280 / 2.395 |
| Source | 364.324 / 425.023 → 364.194 / 376.943 | 5.692 / 7.309 → 5.783 / 8.111 | 1.256 / 2.285 → 1.218 / 2.645 |

workerd 冷 Bridge P50 的变化和同文件对照幅度相近。这里测的是本地服务请求，不含 Telegram 上游、客户端 WebView 和 Cloudflare 边缘进程复用。

短传输复测把 1 KiB 下载、分片上传和 32 Lane 混合各增加至 15 对，使用同轮候选/V0 比值的中位数，以及 10,000 次配对重采样的 95% 百分位区间。

| 对照 | 场景 | 吞吐变化及区间 | 批次 P95 变化及区间 |
| --- | --- | --- | --- |
| V0 自对照 | 32 Lane TCP | −5.8% [−7.9%, −0.1%] | +2.9% [−6.2%, +11.4%] |
| V1 | 1 KiB KWS | −7.3% [−18.7%, +3.0%] | +1.5% [−3.5%, +15.2%] |
| V1 | 分片上传 TCP | −1.1% [−9.5%, +3.8%] | +4.9% [−2.1%, +23.6%] |
| V1 | 32 Lane KWS | −1.7% [−3.0%, +2.0%] | +1.1% [−1.2%, +8.1%] |
| Source | 分片上传 TCP | −1.5% [−5.0%, +2.7%] | +7.5% [+1.7%, +22.0%] |
| Source | 32 Lane KWS | −1.0% [−4.1%, +0.9%] | +0.4% [−2.3%, +3.4%] |

这些区间只反映本机配对样本的重复性。即使相同文件的对照，部分场景也超出目标，反映了基准顺序、运行时资源管理与背景调度的影响。两份候选仍不能进入正式发布。V2 在峰值 RSS 上有正反顺序的同向信号。V4、V5 和 Full 在部分次序的峰值有较大增幅，因此保留为历史比较。V3 因旧准备流程不兼容在功能阶段淘汰。唯一进入默认流程的是能逐字节复现 V0 的 Terser 升级与验证改进。

## 分级并发与回收

Windows 的 8、16、32、64、128 Lane 使用两组合成父会话交错跑 KWS 和 TCP。每版每档 20 轮。该夹具直接运行 Lane，适合验证混合数据与资源回收，HTTP Upgrade 的认证和配额由 workerd 功能测试独立覆盖。

| Lane | 每版本逐字节核对 | 每版本双向事务 | V0 / Source 的活动 Lane 与应用缓冲 |
| ---: | ---: | ---: | --- |
| 8 | 63,160,320 B | 160 | 均为 0 / 0 |
| 16 | 63,488,000 B | 320 | 均为 0 / 0 |
| 32 | 64,143,360 B | 640 | 均为 0 / 0 |
| 64 | 65,454,080 B | 1,280 | 均为 0 / 0 |
| 128 | 68,075,520 B | 2,560 | 均为 0 / 0 |

128 Lane 的应用缓冲采样峰值两侧均为 7,199,488 字节。同机的 Windows 和 Ubuntu WSL 长跑与部分后续检查有重合，长跑用来观察正确性、恢复和回收。

## GitHub 托管验证

公开仓库使用标准免费 runners。性能任务在干净的 Ubuntu runner 上运行相同 V0、相同源码生成的候选、首连及 KWS/TCP，并将原始 JSONL 和输入哈希作为制品保存。托管回归单独验证 Windows、Ubuntu 上的源码、打包、正式单行文件和源码候选。 [免费 runner 计费说明](https://docs.github.com/en/actions/concepts/billing-and-usage) · [性能任务](https://github.com/bababoyi6/hello/actions/runs/48081047319) · [跨平台复跑](https://github.com/bababoyi6/hello/actions/runs/48081822173)

第一轮托管 Windows 的原有 CTR 填充测试用时 5,284 ms，超过 Vitest 的 5,000 ms 上限。固定的片段序列、两路独立 AES-CTR 参考、复用次数断言和原超时均保留。明文及密文比较改用 Node 的严格 Buffer 断言，任一字节不一致仍会使测试失败。修正后本机定向用例用时 10 ms。 [首次托管回归](https://github.com/bababoyi6/hello/actions/runs/48081059001/job/147528930390) · [测试修正](https://github.com/bababoyi6/hello/commit/61f8cbdfb4b417e3491e4d47bd3e2156acc902a8)

修正后两种托管系统均通过原有源码 135 项 Node、打包和 11 项 workerd 测试。独立 V0 文件各通过 135 项 Node 和 11 项 workerd，Source 各通过 136 项 Node 和 11 项 workerd。双服务票据一致性验证在两种托管系统也通过。两侧生成的 V0 和 Source 的 SHA-256 与本地结果完全相同。 [Windows 作业](https://github.com/bababoyi6/hello/actions/runs/48081822173/job/147531650627) · [Ubuntu 作业](https://github.com/bababoyi6/hello/actions/runs/48081822173/job/147531651098)

## 安全、隐私及跨 isolate 边界

| 区域 | 当前边界与本轮处理 |
| --- | --- |
| 密码与派生 | 既有 PBKDF2-SHA256 16,000 次、带域名和用途的 HKDF、Bridge HMAC、截断 HMAC 票据及 CTR 保持二进制兼容。默认 `p` 启用部署完全由密码熵承担抵抗离线猜测的主要成本。新部署宜使用密码管理器生成高熵随机值。对已有站点轮换 `p` 会改变默认模式生成的代理链接。 |
| 会话与重放 | 票据签名、用途、域名和有效期由各 isolate 独立验证。`groups`、Lane 去重、DELETE 撤销、预算及后台限流均为模块内存状态。不能承诺全站即时撤销或全局限额。已建立的 Lane 按本实例观察的撤销及既有绝对期限处理。后台退出清除浏览器 Cookie，签发的后台凭据依旧按原有效期和当前密码校验。 |
| 后台与 API | 后台登录及退出检查同源 Origin，Cookie 为 host-only、`Secure`、`HttpOnly`、`SameSite=Strict`。载体请求允许缺省 Origin 以兼容原生客户端，并拒绝明确的跨源请求。会话 POST、续期和 DELETE 走显式 Bearer，后台 Cookie 与载体认证独立。CSP nonce、禁止索引及缓存控制在发布脚本和功能回归中覆盖。 |
| 资源及拨号 | 只允许固定官方 KWS 与普通 Telegram TCP DC。协议验证、会话预算和待拨号上限在应用层执行。平台 WebSocket 原生队列、WebCrypto 和传输缓冲仍占平台资源，应用预算不能用来推算生产最大 RSS。受验证的格式异常、握手超时与背压关闭路径应释放队列及定时器。 |
| 日志与链接 | 正常应用逻辑没有写入原始认证值或业务帧的日志。Bridge capability 位于客户端协议要求的查询参数，平台请求日志可能记录完整 URL，代理链接仍包含使用它所需的凭据。保持 Bridge 的 `no-referrer` 和私有路由 `no-store`，现场报告只保留时间、阶段、入口和失败类型。 [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) |
| 供应链 | 将 Terser 从 5.46.1 更新至 5.51.4。公告影响带 `sourcesContent` 的输入 source map，Hello 默认构建不接受输入 map。升级前后正式文件、V1、V2、V5 和 Full 的 SHA-256 一致。主包及独立编译实验包的 npm 公告核查均为零条已知问题。 [GHSA-6jpm-p5cq-9q44](https://github.com/advisories/GHSA-6jpm-p5cq-9q44) |

全局原子撤销、重复 Lane 拒绝和精确限流需要一个共享的协调点。可选模式可使用按域名及父会话分片的 Durable Object，先完成经过验签的准入、去重及撤销事务，再建立上游。若要立即停止跨实例已经打开的 Lane，还需由同一协调点拥有连接，或具备明确的可验证通知机制。当前 `PROXY_STATE` 的历史用途是种子初始化。这里沿用默认仅配置 `p` 的部署，未引入新的绑定或全局撤销承诺。 [Durable Objects 设计规则](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)

本地双服务测试已在 Windows 和 Ubuntu 的 workerd 上运行。一个服务签发的合法引导票据由两个独立服务分别创建会话，两侧返回相同的会话令牌、续签令牌和 WELCOME 帧；测试使用仓库的合成旧配置向量。实例内部撤销与计数的作用域由源码中的模块级状态确认。 [双服务测试](../experiments/isolate-boundary.mjs)

## 网络可用性及回滚

本机真实 workerd 使用合成对端及回环 TCP。公网握手、运营商 DNS、Cloudflare 入口与 Telegram 出站应分别观测。HTTPS/TLS 内容加密与握手元数据可见性是两个边界。本轮调研覆盖了公开测量中分层域名过滤、IP 与网络路径变化及加密连接分类。分发文件中的静态改名发生在 TLS 建立后的应用代码，无法改变入口域名、IP 或 TLS 握手指纹。 [GFWeb](https://www.usenix.org/conference/usenixsecurity24/presentation/hoang) · [USENIX 2023 加密流量测量](https://gfw.report/publications/usenixsecurity23/en/) · [Cloudflare WebSocket](https://developers.cloudflare.com/workers/runtime-apis/websockets/) · [Cloudflare TCP](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)

公网、真实 Telegram 客户端、移动切网和中国大陆运营商没有本轮授权测试环境。沿用 [网络验收表](./network-acceptance.md) 和 [合成探针](../experiments/probe-pages.mjs)。在同兼容性日期的测试域名交错比较，分别记录成功率、失败阶段、端到端时间与回滚结果。用户更新仍使用整个单行 JS、原域名和原 `p`。回退时从 Cloudflare **Deployments** 切回上一部署，或从固定的 Git 提交重新复制 V0。 [Cloudflare 回滚](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## 复现

以下从独立分支根目录运行，Node 24。`--check` 核对构建产物与仓库分发件逐字节一致。

```powershell
npm ci
node scripts/build-release.mjs --check
node scripts/test-release.mjs
node experiments/isolate-boundary.mjs
npm ci --prefix experiments/minifiers --ignore-scripts
foreach ($profile in 'v1','v2','v3','v4','v5','full') {
  node scripts/build-release.mjs "--profile=$profile"
}
New-Item -ItemType Directory -Force dist/deep-audit | Out-Null
Copy-Item release/telegram_webproxy.js dist/deep-audit/V0.js
node benchmarks/release-matrix.mjs --phase=memory --passes=120 --profiles=v1,v2,v4,v5,full
node benchmarks/release-matrix.mjs --phase=startup --rounds=100 --profiles=v1
node benchmarks/release-matrix.mjs --phase=transport --rounds=15 --profiles=v1
```

使用另一份干净检出应用 [分配优化补丁](../experiments/source-performance.patch) 和 [释放 reader 补丁](../experiments/source-cleanup.patch)，重新运行 `node scripts/build-source.mjs` 与 `node scripts/build-release.mjs`，将 `dist/release/telegram_webproxy.js` 复制到实验目录的 `dist/release-candidates/source.js`。随后可直接运行 `node scripts/test-release.mjs --artifact=dist/release-candidates/source.js`。补丁中的测试应用于 Source。

```powershell
node benchmarks/release-matrix.mjs --phase=load --profiles=source
node benchmarks/release-matrix.mjs --phase=soak --label=soak-1h --profiles=source --seconds=3600
node benchmarks/release-matrix.mjs --phase=soak --label=soak-24h --profiles=source --seconds=86400
```

`dist/deep-audit/` 保有每组命令、输入哈希和原始 JSONL，长跑输出每分钟记录一行，最后一行含清理后的计数。发布流水线继续校验许可证、模块导入导出、本地 workerd、两段内嵌浏览器脚本、旧版 Dashboard 准备流程及下载文件一致性。实验编译器位于独立锁文件中，Cloudflare 仍可直接使用单行 JS。
