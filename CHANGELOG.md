# 变更记录

本文件记录项目的重要变更。

本项目参考 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) 规范维护变更记录，并使用语义化版本管理正式发布版本。

## [未发布]

### 安全

- 日志脱敏覆盖 `Authorization: Basic/Digest` 与 4 位以上短 Bearer 值，`password=my secret value` 这类带空格的等号赋值也整段抹掉；同时不再把 `/api/v1/openapi.json` 这类接口路径误判成本机路径。
- 能力摘要、访问状态、分享元数据、保留清单与 Agent 产物元数据等 GET 接口补上 `Cache-Control: private, no-store`：此前没有缓存指令，渠道健康/内部配置或受保护文件名可能被共享反代缓存后对未授权请求复用。

- 全局响应头补上 `Strict-Transport-Security` 和 `X-Robots-Tag: noindex`，并关掉 `X-Powered-By`。浏览器只在 HTTPS 响应上采纳 HSTS，本地 http 调试不受影响。
- Agent 产物内容与元数据接口此前没有任何 `Cache-Control`，Bearer 私有图片可能被共享反代缓存后对未认证请求复用；现在返回 `private, no-store, no-cache, max-age=0, must-revalidate`，Agent 错误响应与 `/api/logs` 的鉴权失败响应同样不再可缓存。
- 上传的编辑源图按文件头核验 PNG/JPEG/WebP 签名：`File.type` 是客户端声称的 MIME，伪造类型会让非图片字节原样转发给上游。
- Agent 产物内容与分享读取在真实路径上复核输出目录边界：产物目录里的文件被替换成指向目录外的符号链接时，读取会被拒绝（需要本地写权限才能布置，属纵深防御）。
- 本地部署门禁改为解析 `.env.local` 里的 Compose 插值（`${VAR}`、`${VAR:-default}`）后再判断自动清理开关：以前读到的是表达式字面值，写成 `${ENABLE_CLEANUP:-false}` 会绕过 `--allow-image-auto-cleanup` 确认；解析遵循 Compose 语义（`${VAR:-default}` 在变量为空或未设置时用默认值），无法解析的表达式一律按已启用处理，缺确认就拒绝部署。
- 应用日志与 SSE 错误事件统一脱敏：上游错误原文里的密钥（`sk-`、`Bearer`、GitHub/AWS/Stripe 等）和本机绝对路径不再写进持久日志或下发给客户端。
- 日志上下文改为先脱敏再落盘和镜像到控制台；日志接口和 Agent 状态/诊断/结果接口统一返回 `private, no-store, no-cache, max-age=0, must-revalidate`，受访问码保护的图片与缩略图缓存从一年 `immutable` 收紧为 `private, max-age=86400, must-revalidate`（仍带 ETag 走 304）。
- 上游错误响应体最多读取 8KiB（超出即取消读取），不再把整个错误页读进内存。
- 读取产物、图片、缩略图和分享内容前统一按真实路径（realpath）复核目录边界，符号链接逃逸在 stat/流式读取之前被拒绝，分享内容目录校验失败时按拒绝处理（fail-closed）。

### 修复

- 运行中的 Agent 任务不再因为超过请求 TTL 被状态和结果接口判为过期（410）：租约仍在续期的运行中/排队中任务继续可读，租约已丢的仍按过期处理。
- 上游流式请求超时不再被当成用户取消：超时改用独立错误类型，SSE 会发出 error 事件并按需回退，不再静默关流让客户端干等。
- 取消生成会中止所有在途请求并让并行/提示词批次停止领取新任务；以前只中止最后登记的那一个 controller，其余请求继续跑并继续计费。
- 释放已取消请求和保存产物改为在事务内重新校验租约归属（Postgres 加行锁）：旧执行方不再能把新执行方的租约和结果一起删掉。
- 流式生成与编辑在图片数量少于请求张数时不再按成功返回，而是走错误路径明确报出少了几张。
- 多个标签页同时保存历史改为在 IndexedDB 事务内合并：别的标签页刚生成的记录不会被旧快照覆盖，随后的孤儿回收也不会把对应图片删掉；本页主动删除的条目仍会同步删除。
- 编辑源图的预览按选择顺序占位写入，不再因 FileReader 完成顺序不同而与文件顺序错位（删除按钮会删错图、首图对不上）。
- 页面 SSE 流缺少最终 `done` 事件时按失败处理，不再把被截断的流当成成功提交历史。
- HF 部署准备源码树失败时会清理临时目录，不再在系统临时目录里留下半个源码树。
- 跑得比 TTL 还久的 Agent 任务在完成、失败或被回收时会从终态时刻重新起算回放窗口：以前完成瞬间 `expires_at` 已在过去，状态接口报 410、清理扫描随即把用户已付费的结果和产物文件一起删掉。
- 被回收成 `orphaned` 的任务不再在超过 TTL 后被报成 410：同键重试仍按「可重试」处理，避免客户端换新键重跑导致重复计费；回收同时清掉旧执行的租约归属，迟到的旧执行既写不进产物也改不了终态。
- 清理过期 Agent 请求时先提交数据库删除、再搬移产物文件：Postgres 实现在提交前搬文件，事务回滚或进程崩溃会留下「记录还在、文件已没」的产物。
- SQLite 的产物归属校验与完成写入改为 IMMEDIATE 事务，先读后写不再撞 `SQLITE_BUSY_SNAPSHOT`。
- 编辑的流式路径补上 `expectedImageCount`：上游少回图片时不再静默按成功下发。
- 编辑源图预览改为同步生成 blob URL，并按文件列表渲染槽位：删图/换图/历史「发送到编辑」之后不再出现空白预览、错位或无法删除的图。
- 多标签页历史增加删除墓碑（条目 id 与整库清空时间点）：一个标签页删掉的记录不会被另一个标签页的旧快照写回来。
- 跨标签页「正在生成」标记改为按标签页记录并定时续期：两个标签页同时生成时先结束的不会清掉对方的标记，超过 10 分钟的批量任务也不会让标记过期导致孤儿回收误删新图。
- 插件式懒加载失败不再永久缓存：动态 import 一次失败后下次调用会重试，不会把一次网络抖动变成整场会话不可用。
- 流式 `done` 的元数据短于已收到的 `completed` 时保留尾部图片，并按 `image_count` 校验数量，不一致时报错而不是静默截断。
- 部分成功后失败的流式请求在 error 事件里带上已完成张数（`partial_image_count`）与元数据，页面把已到手的图片先存进图库和历史再提示失败，不再随错误一起丢弃。
- 用户主动取消批量生成（含调度器在发请求前暂停）不再被当成失败：不写失败历史、不弹红色报错，只给中性取消提示。
- 失败任务已经到手的图片不再被丢掉：批处理按 job 顺序把失败 job 的部分图片与成功结果一起提交；单请求在 done 校验失败、传输中断、缺少 done 时也会把已收到的 completed 图片挂到错误上先落盘再提示失败。
- 取消生成的失败上报不再能改写已回收记录：`failRequest` 加终态围栏（默认只允许 running/pending，显式释放成功结果时放行 succeeded），迟到的旧执行改不掉 orphaned/failed 记录。
- 完成写入的归属校验改为严格相等（三端一致）：回收清空 `lease_owner` 并把带产物的记录恢复成 `succeeded` 后，迟到的旧执行不再能覆盖已恢复的结果（此前 `lease_owner IS NULL` 会放行，结果引用未入库的产物）。
- Postgres 清理过期请求在「删除已提交」之后搬运/删除产物文件失败时只记日志并返回删除数量（与 SQLite 一致），不再把业务请求打成 500。
- 控制台日志镜像同样走脱敏：`appLogger` 之前把原始 message/context 直接交给 `console.*`，生产环境 stderr 进容器日志等于绕过了落盘那层脱敏。
- 非 2xx 上游响应体读到一半超时时改判为 `ImagesApiStreamTimeoutError`（原来抛 AbortError，被上层当成用户取消返回 499，跳过了同步回退）。
- `/api/agent/models` 目录按认证状态返回不同视图，缓存头从 `private, max-age=30` 改为 `private, no-store`：私有缓存会把带渠道 id/host 的完整目录回给随后未认证的同一请求。
- 孤儿图片回收前复查「最近有标签页在写图」标记：生成标记在请求结束时撤销，而历史条目要等 React 副作用才落库，中间窗口会把别的标签页刚付费的图删掉。物化图片在组件卸载后不再创建 objectURL。
- 墓碑过期 key 清理改为复查原始值后再删，避免删掉长寿命标签页刚补写的删除记录。
- 状态存储的 `completeRequest` 返回是否真正写入：归属围栏拒绝写入时，生成/编辑路由不再返回引用未入库产物的响应，改回 409 `request_in_progress` 让客户端用同一幂等键重试；内存实现同步取记录再判断写入，消除了检查与更新之间的异步窗口。判定按「假值即未写入」归一化（`Boolean(...)`）：误报 409 只会让客户端重试拿到已落盘的结果，误报成功则会把幽灵产物引用发出去。
- 跨标签页历史墓碑与「正在生成」标记改为每个标签页只写自己的 key、读取时合并，不再有读改写互相覆盖导致的丢更新（墓碑身份按文档实例生成，避免 `window.open` 复制 sessionStorage 后两个写方共用 key；过期 tab key 读取时清理）；清空历史按点击时刻条件删除并只回收不再被引用的图片，清空期间别的标签页新保存的条目不会被一起抹掉；页面卸载时停止生成活动续期定时器；异步图片/缩略图加载在卸载、删除或清空之后不再把 objectURL 写回缓存（避免泄漏），StrictMode 下重新挂载会复位卸载标记，缓存代次变化后触发一次重渲染重新加载仍存活的图片。
- 日志脱敏把 RFC 7616 `Digest username=..., response=...` 参数列表整体抹掉，并允许值里出现标点（`password=hunter2!backup`、`password=!leading`）。
- 技能脚本的批量失败记录在 manifest 里不再写入 base64（复用成功的脱敏规则只留 `b64_json_length`），完整字节仍只在 stdout `results[]` 里；失败输出的缺省 `output_format` 跟随请求格式（编辑默认 webp），不再一律写成 png。
- 日志脱敏补上完整 Bearer token 字符集（含 `+ / ~ =`）、键名明确的凭据字段（`authorization`、`apiKey`、`token`、`password` 等，含嵌套转义 JSON 与带空格的 `key: value` 值）以及 `C:\...`、`/workspace/...` 等其它根目录的绝对路径；持续探测 304 响应也带同一条缓存策略。
- 技能脚本的页面 SSE 失败输出带 `error.partial_images`（与成功输出同格式、含 base64）：部分成功后失败时已付费的图可以直接从失败 JSON 落盘，不再只报文件名；生成、编辑、批量三个脚本共用同一契约，批量结果的 `results[].error.partial_images` 同样保留。

### 性能

- 流式图片落盘不再对同一张图解码两次：签名校验与格式归一已经解出字节，写盘直接复用该 buffer（4MB 的 base64 每次少解一次，约省 2.5ms 与一份临时缓冲）。
- 页面 SSE 的 `done` 事件不再重复携带全部图片 base64：每张图的字节只在 `completed` 事件里发一次，`done` 带元数据与 `image_count`，客户端按索引沿用已收到的字节。4 张 4K 图的批量流不再多传一次全量 base64（约省一半响应体积与一次等量的 JSON 解析内存）；技能脚本与页面客户端的既有回退逻辑天然兼容。
- `dexie` 从首屏同步加载改为按需加载：首屏不碰 IndexedDB，约 30KB gzip 的 Dexie 代码移出首屏包，首次读写历史/图片时才加载。
- 图片编辑的蒙版校验改为边解压边按行扫描透明像素，不再整图解码再复制一份像素数组：8191x4096 的蒙版单次校验内存从约 465MB 降到约 97MB。
- Agent 的 `path` 响应模式不再为每张图片额外编码并保留 base64（10 张 1MiB 图可少留约 14MB 字符串），`b64` 模式行为不变。

## [2.5.0] - 2026-12-10

此前 100 个提交（12 个新功能、44 个修复）一直挂在「未发布」下，版本号停在 2.4.0。

### 新增

- 生成接口增加按客户端限流（默认 60 次 / 60 秒，窗口内超限返回 429 并带 `Retry-After`）。此前只有渠道并发队列，它限制的是同时跑几个、不限制单位时间提交量，共享访问码一旦扩散就能无限刷额度。额度可用 `VJ_RATE_LIMIT_MAX` / `VJ_RATE_LIMIT_WINDOW_MS` 调整，`VJ_RATE_LIMIT_DISABLED=1` 可临时关闭。
- 限流的客户端标识按可信代理跳数从右端取值（`VJ_TRUSTED_PROXY_HOPS`，默认 1），不再采信客户端自带的最左 `X-Forwarded-For`；直连部署设 0 则完全忽略转发头。
- 四个计费入口（页面生成、Agent 生成、Agent 编辑、Agent 服务端编排/任务）共用同一份额度，计数放在**鉴权之后**：未授权的请求不会再消耗计费额度。
- Agent 侧的 429 改走自身错误契约：嵌套 `error`、`retryable: true`、`request_id` 和 `X-Request-Id`，技能脚本能据此按 `Retry-After` 重试。OpenAPI 的 429 响应也补上了 `Retry-After` 和 `X-Request-Id` 头声明，文档跟实际返回一致。
- 编辑表单按需加载时补了一个同高度静态占位，弱网下首次切到「图像编辑」不再是一片空白。
- 新增暗色模式与主题开关（此前深色令牌已定义但界面上没有入口，也不跟随系统偏好）。
- 文件系统存储的图片也提供 320px 缩略图，历史列表不再加载整图。
- 分享创建增加每日额度，避免循环调用把磁盘写满。
- 渠道冷却时告诉用户还要等多久，生成中显示已等待时长并支持取消。

### 变更

- `/api/runtime-capabilities` 的未鉴权响应收窄为公共摘要（默认模型、流式默认值、批量开关），渠道数量、健康度、队列容量、恢复探针和 provider manifest 只下发给通过鉴权的调用方。此前未鉴权即可读到 6.4KB 运行配置，外部能据此推断渠道规模。
- 同一路由的异常分支不再把原始 `error.message` 回给未鉴权调用方：完整原因只写日志并返回给已鉴权请求（运维排障仍能看到具体缺哪个环境变量）。
- 未鉴权视图只在配置了 `APP_PASSWORD` 的部署里生效。只配 Agent 令牌的部署里页面拿不到 cookie、永远无法升级，这时继续返回脱敏视图，避免保留策略与 Responses 选项凭空消失。
- 限流的追踪表满（5000 个来源）时不再淘汰活跃客户端：淘汰会把已被打满的计数清零，改为先清理过期条目、再挡下新来源。

### 修复

- 历史卡片上的「生成失败」徽标用了 `text-destructive-foreground`，但主题里从未定义并映射这个 token，文字实际继承了默认前景色，压在实心红上只有 3.57:1。补上 token（浅色用近白、深色用深墨）并把 `--destructive` 压深一档。
- 生成表单的选中态选项条（自动 / 1 / 高 / WebP）原本是 4.18:1，13px 以下不达 AA。把浅色主题的 `--primary` 从 `oklch(0.573 …)` 压到 `oklch(0.52 …)`，主色按钮上的白字同时从约 4.4 提到 5.8。
- 历史元信息的 `/` 与 `·` 分隔符分别是 3.33:1 和 2.23:1，属于可见文字；统一提到 90% 透明度后为 4.9:1。
- 编辑表单的加载占位改成 `motion-safe:animate-pulse`，尊重 `prefers-reduced-motion`。
- 跨站来源校验现在比较「协议 + 主机 + 端口」整体，不再只看主机名：同主机其它端口的页面、或换了协议的来源都会被拒。
- 分享创建补上跨站来源拦截（multipart 是简单请求，此前跨站页面不触发预检就能写 30MB 文件）。
- 访问码登录增加失败次数限流（`VJ_AUTH_ATTEMPT_MAX` / `VJ_AUTH_ATTEMPT_WINDOW_MS`，默认 10 次 / 15 分钟，按来源 IP；成功后清零），此前可以无限次撞库；设为 0 可整体关闭，避免共用出口 IP 时被恶意锁住。
- `npm run start` 默认只绑 `127.0.0.1`；显式指定非回环地址但没有设置 `APP_PASSWORD` 时直接拒绝启动，与容器入口的策略对齐。
- CI 里「CSP 策略是否进服务端产物」的断言此前排在构建之前，在干净检出上每次都被静默跳过；现在改为构建之后单独执行。

- 渠道恢复探针失败不再导致永久锁死。此前只要 `requireProbeForRecovery` 打开且探针始终不成功（上游 `/v1/models` 返回 403、网关 HTML 页等都会被判为失败），该渠道就会被永久排除在轮换之外，只有重启进程才能恢复；现在同一候选连续 5 次探针失败后会解除「必须探针成功」的闸门，退回按时间自然到期的冷却，探针成功仍然立即放行。
- 客户端取消请求不再被当成渠道故障。页面链路此前把 `AbortError` 计入「该渠道流式不可用」，并且会再补发一次非流式请求；现在取消与 Agent 链路一致，不打标记、不补发，被取消的请求不再消耗第二次上游调用。
- 流式不可用标记增加有效期（15 分钟）。此前标记只在本地日期跨天时清空，一次 5xx 抖动或一次用户取消就会让该渠道在整个自然日内不再走流式。
- 失败冷却开始参考上游的重试窗口。上游通过 `Retry-After` 响应头或 `retry_after_seconds` 字段给出的等待时间会与本地冷却时长取较大值（仍受 24 小时上限钳制），避免冷却一结束就立刻再次撞上同一个限流。
- 全渠道冷却不再被报告为配置错误。冷却中的渠道会返回 `channel_unavailable` 并带 `retryable: true` 与 `retry_after_seconds`（最早恢复时间），Agent 端不再把它降级成 `configuration_error`；只有渠道确实无法提供某个请求方式时才仍按配置问题返回。
- 渠道并发租约增加兜底回收。流式响应既没读完也没被取消时，租约不会永久占用槽位；新增 `OPENAI_CHANNEL_MAX_STREAM_LEASE_MS`（默认 1 小时）到期自动回收，正常释放仍然幂等。
- 渠道健康摘要如实反映请求方式级冷却。此前只要凭证和渠道本身没冷却就算健康，即使它支持的所有请求方式都在冷却；待探针数量也不再按集合大小相加重复计数，改为按凭证/渠道去重。
- `npm run deploy:local` 在 compose 于重建阶段失败时会说明本地服务已停机，并自动把被停掉的容器重新拉起、等待健康检查通过后报告 `recovery.recovered`；部署仍按失败退出，不会把失败当成功。
- 参考图计数徽标在窄屏上不再折行。390px 宽的手机上「0 / 10 张」会被挤成三行并把上传说明压窄，现在固定单行显示。
- 手机端不再绘制自定义滚动条。小于 1024px 时隐藏 `literary-scrollbar` 与根滚动条，交给系统自带的滚动提示；此前那条 8px 灰条浮在卡片外侧，在内置 WebView 里看起来像无主元素。
- 手机端首屏信息层级收敛。运行时状态改成一个短标签（完整说明保留给桌面和读屏），请求方式入口不再画成第三个带框按钮，语言和主题并成一组设置控件。
- 禁用的主操作按钮保留主色。此前灰底灰字读起来像坏了，现在降透明度保留主色，仍然明确是不可点状态。
- 批量模式没有待提交任务时，底部不再显示「请求 0 张图片」，改为「还没有待提交的任务」。
- 尺寸和比例按钮的图标改成按真实比例绘制的实心色块。此前用的是 lucide 的方框和横竖矩形，缩到 12px、半透明后与未勾选的复选框几乎一样，读起来像「这里要勾选」。
- 浅色主题的主色和次级文字各压深一档。实测白字压在主色上是 4.48:1、次级标签是 4.28:1，都低于 WCAG AA 对正文字号的 4.5:1 门槛；调整后达到门槛，深色主题原本已达标。
- 测试并发上限从 8 降到 4。16 核机器上并发 8 跑全量时，路由测试有 12 个用例撞到 60s/120s 超时（含一条 400!==200 的连带失败）；这批用例会起本地假上游并 spawn 子进程，并发 8 时互相抢 CPU 和端口，单独跑是 26/26 通过、该用例 1.26s。
- 首屏改为服务端渲染工作台：入口密码要求由根布局按 `APP_PASSWORD` 直接算出传给客户端，不再等客户端请求。实测暖缓存首屏 FCP 从 5408ms 降到 464ms、LCP 从 5908ms 降到 2480ms；代价是水合变重，TBT 从 1386ms 升到 2490ms。
- 路由默认值测试的首条用例显式放宽到 180 秒：它要首次加载整条路由依赖链，实测单独跑 33.6 秒、并发下会超过默认 60 秒。
- 编辑表单改为按需加载，并且只在「图像编辑」模式下挂载：首屏 SSR 从 357 个 data-slot、154KB 降到 272 个、114KB，首屏 chunk 从 1229KB 降到 1207KB（未压缩）。

## [2.4.0] - 2026-11-25

### 新增

- 增加模型目录 API、渠道模型白名单和 `/models` 主动探测，工作台与 Agent Skill 可读取配置声明并按渠道能力选择模型。
- 新增图像模型族登记表 `src/lib/image-model-family.ts`，把尺寸语义、透明背景与编辑支持从散落的模型名硬编码收敛为一张声明式表；已登记 OpenAI gpt-image 系、DALL·E、Gemini 图像、Imagen、FLUX、Seedream、Qwen-Image、SD/SDXL、Recraft、Ideogram、Midjourney 和 NovelAI，未登记模型仍按 provider_defined 处理。
- 模型目录条目新增 `family`、`family_label`、`supports_edit`、`allow_transparent_background` 和 `recommended_presets`，Agent 端无需自行维护模型清单。
- 新增 `gpt-image-2.6` 模型族（`gpt-image-2.6-flare`、`gpt-image-2.6-sunburst`），费率与 2.5 一致。2.6 的 `complexity` 规划算力控制已接入 Agent 生成契约：仅 2.6 族放行 `low`/`medium`/`high`，省略时不向上游发送；其他族传入该字段会明确报错而不是静默丢弃。
- 2.6 的 `markup` 标注引导编辑、`svg` 矢量输出与 `gif` 动画输出（含 `frame_count`、`frame_duration_ms`）暂未代理：输出格式白名单仍只有 png/jpeg/webp，产物管线建立在栅格图之上。这些上游能力通过 `/api/agent/models` 的 `upstream_only_capabilities` 如实披露，避免调用方误以为本服务已支持。
- 新增 `xai-grok-imagine`（`grok-imagine`、`grok-imagine-edit`、`grok-imagine-image*`）与 `z-image` 两个模型族，此前它们会落到 `custom` 分支，导致尺寸语义、编辑支持与能力声明全部失准。
- 质量档判定改为由模型族登记表驱动：族表新增 `extendedQualityTiers`，只有声明扩展档的族（2.5、2.6）才放宽到 `xhigh`/`max`，其余族保持 `low`/`medium`/`high`/`auto`；登记表若声明了契约常量之外的档位会被忽略，不会放宽出新的未声明取值。
- 新增 `IMAGE_MODEL_LIFECYCLES`，按模型 id 记录官方关停计划（`gpt-image-1` 已于 2026-10-23 关停，`gpt-image-1.5`/`gpt-image-1-mini` 于 2026-12-01 关停，`gpt-image-2` 于 2027-02-10 关停，`dall-e-2`/`dall-e-3` 已于 2026-05-12 关停），`/api/agent/models` 的 `known_models[]` 会带出 `lifecycle` 字段用于提示迁移。
- 模型目录条目新增 `extended_quality_tiers`、`supports_complexity`、`upstream_only_capabilities` 与 `lifecycle`，调用方无需自行维护模型能力清单，也能区分本服务已代理与仅上游支持的能力。
- 新增渠道级输出尺寸策略 `output_dimensions`（`requested` | `upstream_controlled`），可在 `OPENAI_CHANNEL_N_PROVIDER_MANIFEST` 中声明。部分中转渠道会忽略请求中的 `size` 恒定返回固定尺寸，此前这类渠道只要显式指定尺寸就会收到 `image_dimension_mismatch`；声明 `upstream_controlled` 后服务端不再缩放，直接接受上游真实尺寸并把 `width`/`height` 如实写进结果，能力接口同步暴露 `output_dimensions` 与说明。
- 渠道忽略 `n` 时可如实声明 `constraints.generate_count` / `edit_count`，例如 `{"min":1,"max":1}`，把多图请求在契约层提前拒绝；此前 `n=3` 只返回 1 张却不报错，属于会被误判为丢图的静默降级。
- 新增 `docs/product/image-model-families.md`，说明登记表的三种尺寸语义、已登记模型族、能力字段含义与 2.5 系的官方约束。
- 增加跨域图片结果的 HTTPS、DNS、代理和响应大小安全校验，并补充内容安全策略和安全响应头。
- DSH 插件新增编辑、批量、产物分享和统一诊断工具；生成与编辑结果以 DSH 图片附件返回，计费与分享调用接入 DSH 审批，并注册运行时 skill 说明调用规则。

### 变更

- 已关停或即将关停的 `gpt-image-1`、`gpt-image-1.5`、`gpt-image-1-mini` 从对外模型清单移除：不再出现在 `/api/agent/models` 的 `known_models[]`、工作台模型下拉兜底列表与 OpenAPI `models` 枚举中。成本费率、模型族归属、生命周期提示与历史尺寸回填仍保留，用于读取和统计旧记录；显式把旧型号设为 `OPENAI_IMAGE_MODEL` 时仍按其 legacy 尺寸语义处理。
- 统一 `gpt-image-2` 为兼容性默认图片模型；`OPENAI_IMAGE_MODEL`、渠道模型声明和 provider-defined 尺寸继续支持自定义模型。
- 新增 `gpt-image-2.5`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst` 三个 OpenAI 官方图像模型：按官方文档与 `gpt-image-2` 相同的尺寸约束（16 倍数、1:3~~3:1、单边 ≤3840、总像素 655,360~~8,294,400）处理，并新增 `xhigh`、`max` 两个质量档；默认模型选项、成本面板与历史尺寸回填同步纳入，官方定价与 `gpt-image-2` 的 token 三档一致；`gpt-image-2-1k` 仍是项目内 1K 别名。
- 渠道合成为多个渠道共用时，只有当所有渠道都声明 `upstream_controlled` 才整体放宽输出尺寸策略；只要有一个渠道保证按请求尺寸出图，合并结果仍保持严格契约，避免被宽松渠道带偏。
- 尺寸与透明背景校验改由模型族登记表驱动：legacy 白名单族（gpt-image-1 系、DALL·E 系）保留预设尺寸限制，其余族与未登记模型只做本地资源上限保护，语义交给上游。
- DSH 插件改用标准 YAML 配置，支持 `AGENT_API_TOKEN` 与环境 URL 覆盖，并补齐模型、代理、错误和任务轮询说明。
- DSH 插件升级到 0.2.0，声明 `engines.dsh` 为 `>=0.2.1-rc.5 <0.3.0-0` 以通过 DSH 安装期兼容性检查。上界写成 `<0.3.0-0` 而不是 `<0.3.0`，是因为 DSH 门禁按 `includePrerelease` 比较，`<0.3.0` 会放行 `0.3.0-alpha.1`、`0.3.0-rc.1` 这类未实测的预发布版；`<0.3.0-0` 才能把它们全部挡在外面。`dsh-tools` 对等依赖同步改用同一区间（原来是逐个版本的硬白名单，每发一版 DSH 就要跟着改），两个依赖改为 optional 以免宿主缺失时安装告警。工具参数不再暴露服务端拥有的 `stream_mode`、`streaming_strategy` 和 `force_request`，编辑源图改由 DSH 文件系统读取。
- Agent、页面 API、运行时能力、OpenAPI 与 Skill 脚本的错误分类、鉴权、请求方式和渠道路由契约保持一致。
- 新增渠道能力矩阵的用户确认门禁；四种方式固定实测，默认仅启用 `images-non-stream`，其他通过方式必须显式选择。

### 修复

- 修复 `npm audit` 报出的 10 项依赖漏洞（2 high / 8 moderate）：`brace-expansion` 兼容层由 5.0.9 升到 5.1.0 修复 3 项递归/重写 DoS；`happy-dom` 由 `^20.10.6` 升到 `^21.0.4` 修复 3 项（import alias 逃逸、iframe/link SSRF、cookie 域伪造）；`minimatch` 通过定点 `overrides` 把两个开发者工具（`@trivago/prettier-plugin-sort-imports`、`@typescript-eslint/typescript-estree`）的 9.x/10.x 顶到 11.0.9，修掉 globparts 放大 DoS。定点而非全局覆盖，避免把 eslint 使用的 `minimatch@3` 一并升级破坏 lint。

### 测试

- 补齐模型目录、CSP、远程图片安全、模型路由、请求错误分类、脚本参数和 DSH 插件回归测试。
- 依赖修复后复跑全套校验：`npm audit` 归零、`npm ci` 可解析、1731 条测试 1730 pass / 1 skip / 0 fail、lint / format / 脚本语法 / 生产构建 / `docker build --check` / actionlint / 4 套 Compose 配置全部通过。

## [2.3.0] - 2026-08-13

### 新增

- 强化响应式图片创作工作台，覆盖生成、编辑、批量任务、历史复用、分享、保留策略、成本与耗时摘要、移动端操作和中英文界面契约。
- 扩展 Agent API、OpenAPI 和运行时能力声明，提供服务端编排、任务轮询、产物管理、结果反馈、渠道健康、请求方式和诊断信息。
- 为 Agent 技能增加预演与契约检查、按后端能力校验、批量续跑与尺寸校验、路由诊断和真实上游能力矩阵流程。

### 变更

- 图片渠道路由改为按实际请求方式、凭证健康状态、模型、尺寸、背景、上传和遮罩约束筛选候选渠道。
- 支持混合渠道的离散图片数量范围和 `partial_images` 范围，能力接口、页面、Agent、OpenAPI 和 Skill 保持同一契约。
- 明确 Responses 图片后端的非流式和 SSE 语义：非流式不发送未使用的 `partial_images`，流式仅接受有效预览范围。
- 统一工作台的提示词长度、图片数量、尺寸、源图上传、遮罩、背景和后端兼容性校验，并改善错误提示、状态恢复、历史成本显示和结果操作。
- 完成 Visual Journal 品牌、npm 包名、Agent Skill 路径和 Hugging Face Space 目标迁移，固定 Space 为 `misonL/visual-journal`，并同步运行时 User-Agent、保活工作流和部署脚本。
- 将真实上游服务端渠道冒烟验证默认改为通过 HTTP 访问 Docker 服务，输出实际渠道、请求方式和上游主机，并在 Agent 请求后清理测试产物。
- 将仓库贡献指南、环境变量示例、产品与部署资料、Agent 技能文档统一为中文，清理历史审查、计划和设计过程文档。

### 修复

- 修复非流式图片响应、混合渠道范围不相交和后端默认值处理，避免能力接口 500、合法请求误报 422/503、自动默认值选择错误和冷却渠道误选。
- 修复 DSH 插件两处健壮性问题：网络不可达时错误对象只是裸 `TypeError: fetch failed`，不带 `code`/`retryable`，而插件把自己的 skill 说明写成「按 `code`、`retryable`、`retry_after_seconds` 决策，不要解析错误文案」，模型据此无从判断该不该重试；现在传输失败统一包装为 `code: network`、`retryable: true` 并带上 `ECONNREFUSED` 这类底层原因，调用方主动取消时仍原样抛出，不计为可重试失败。另修门禁测试：找不到 DSH 时三条兼容性断言会被静默跳过、整套测试仍以退出码 0 通过，等于门禁从未生效；改为缺 DSH 时明确失败。
- 修复页面与 Agent 编辑路径遗漏图片数量、源图文件大小、总上传量、遮罩、背景和尺寸限制的问题。
- 修复分享错误、批量提示词超限、历史记录成本与结果操作状态、窄屏布局和本地化文案等工作台回归问题。
- 将 `brace-expansion`、`js-yaml` 和 `nanoid` 更新到安全版本，并通过 npm override 固定受影响依赖版本。
- 补齐版本、文案、路由、能力、上传边界、脚本参数和并发临时目录隔离的回归测试与文档漂移检查。

### 升级提示

- 自动化脚本引用的 Skill 根目录需从 `skills/gpt-image-playground-agent/` 更新为 `skills/visual-journal-image-agent/`；API 路径和环境变量保持兼容。
- Docker Compose 默认仍使用 `images-api` 和 `auto`；Responses 图片后端只有在显式配置 `ENABLE_RESPONSES_IMAGE_BACKEND` 与顶层模型后才会启用。

## [2.2.0] - 2026-07-28

### 新增

- README 增加 Hugging Face 官方复制入口，供其他用户创建独立的私有 Space；复制流程不会继承正式服务的凭证，并明确私人副本不由固定 Space 部署脚本更新。
- 增加工作台生成活动状态播报、短屏布局和 API 设置弹窗的回归测试，覆盖生成、批量、继续编辑和配置草稿生命周期。
- 增加共享 DOM 测试辅助模块以及可转发 Node test runner 参数的脚本测试入口。
- 增加默认关闭的 WebUI 文件系统图片自动清理，可配置保留天数，并通过运行时能力接口查询配置和最近执行摘要。
- 增加 WebUI 文件系统图片的批量永久保存：启用自动清理后可在最近生成中设置或取消自动清理保护，状态跨 Docker 工作进程持久化。

### 变更

- 产品正式名称统一为“图像手记 / Visual Journal”；现有技术标识保持兼容，并同步更新 Space 卡片、浏览器图标、访问码文案、历史下载名和运维标识。
- 默认上游请求和上游能力探针 User-Agent 统一为 `visual-journal` 品牌标识。
- Agent 状态库初始化、请求恢复和测试重置遵循显式资源释放顺序；运行中不允许切换状态库配置。
- 本地部署在启用 WebUI 自动图片清理时要求显式确认，避免发布后立即清理历史图片。
- Prettier 与 Tailwind 格式化插件升级到当前兼容版本，并收敛现有源码格式。
- Node.js 最低版本统一为 `22.15.0`，启动器、诊断脚本、客户说明和部署文档使用同一版本门槛。
- 安装流程会确认 npm 支持 `--strict-allow-scripts`，避免旧 npm 静默忽略 `allowScripts` 白名单。
- 独立启动脚本显式加载 Next.js 运行时环境，测试和版本检查脚本改为支持显式测试文件与 runner 参数。
- 工作台、历史面板和移动端抽屉的可滚动区域与操作可达性按短视口约束收敛。
- 渠道失败冷却默认关闭；需要自动临时移出失败渠道时，必须显式设置 `OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED=true`。
- WebUI 图片清理启用后默认保留 30 天，并在启动时及之后每 6 小时执行；仍由 Agent 状态库登记的产物不会被提前删除。
- 手动删除 WebUI 图片会同步清理永久保存标记；永久保存不改变 Agent 产物的生命周期或手动删除语义。

### 修复

- 非活动生成表单不再显示当前表单之外的高分辨率流式建议。
- 修正生成完成、批量进度和继续编辑之间残留活动状态导致的实时播报错误。
- 修正 API 设置弹窗常驻挂载后的草稿回填、焦点恢复和重复测试生命周期问题。
- 修正移动端运行时状态加载引起的首屏布局位移，并增加键盘跳到主要内容入口。
- 清理本地临时图片日志并将 `tmp` 目录加入忽略规则，避免运行产物进入版本库。
- 修正图片输出目录在进程启动时被冻结的问题，避免运行目录变化时测试或后台任务读写错误的图片目录。
- 规范化清理目录和 Agent 产物的真实路径，避免 macOS 路径别名导致仍在保留期内的 Agent 图片被误删。
- 补充 Images JSON、Images SSE、Responses JSON 和 Responses SSE 四种 Agent 请求方式的产物清理生命周期回归测试。

## [2.1.0] - 2026-06-14

### 新增

- 增加渠道凭证并发队列，超出单凭证容量的请求会按队列等待，并通过运行态能力接口暴露队列容量、等待上限和当前队列状态。
- Agent 技能脚本支持默认 WebP 高质量输出、图像格式转换、Responses image_generation edit 的页面 SSE 路由，以及批量脚本按运行态容量限制有效并发。
- 增加 Matsca upstream profile，支持 Matsca 直连渠道的尺寸、`partial_images`、透明背景和上传限制口径。

### 变更

- 图片默认输出格式调整为 WebP，默认压缩质量为 `100`；需要无损归档或透明边缘复核时可显式选择 PNG。
- 渠道失败冷却默认时间调整为 `30000ms`，并增加 `OPENAI_CHANNEL_FAILURE_COOLDOWN_ENABLED` 以允许关闭渠道或凭证冷却。
- 页面端 `/api/images` 的生成和编辑都支持 `IMAGE_GENERATION_BACKEND` 与 `IMAGE_STREAMING_STRATEGY` 运行时默认值，Responses 编辑仍明确走页面 SSE 路径。
- README、`.env.example` 和 Agent 技能文档补齐渠道队列、默认后端、默认流式策略、WebP 输出和 Responses 编辑路由说明，避免把 Docker Compose 误解为默认 Responses 后端。

### 修复

- 修正移动端提交 footer 的可达性和测试覆盖，避免生成或编辑按钮在窄屏下被遮挡或状态不一致。
- 修正渠道容量队列错误被误计入上游渠道冷却的问题，队列满或等待超时不再污染渠道健康判断。
- 修正 `image_backend` 被图片上传字段解析误判的问题，避免页面 SSE edit 里控制字段被当作源图文件。

## [2.0.0] - 2026-06-06

### 新增

- WebUI 增加 `图像手记` 工作台的显式批量模式：多条提示词逐行形成独立任务，批量进度、暂停、失败项复用和批次历史保持可追溯。
- WebUI 在省心模式和专业模式中展示“并发批量”状态；只有用户手动启用且当前流式策略、任务数量和渠道容量满足条件时，才会把多图或多提示词拆成并发流式任务。
- Agent 技能批量脚本支持 `--concurrency N` 并发执行、追加写入清单、续跑、尺寸校验、失败重试和页面 SSE 原始事件留档。
- 增加 `npm run version:check`，校验 `package.json`、`package-lock.json`、README 版本徽章和 `CHANGELOG.md` 版本链接一致。

### 变更

- API URL 校验允许无凭据、无查询参数和无片段的 `http` 或 `https` OpenAI 兼容根地址；自定义 API URL 仍必须与自定义 API Key 成对提供，避免服务端密钥转发到未知地址。
- WebUI 结果区和最近生成记录补齐连续工作流动作：继续编辑、做变体、复用提示词、对比、收藏和批次折叠，批量模式的底部提示词动作以当前可见批量提示词为准。
- `npm run verify` 和 `npm run verify -- --quick` 默认执行版本元数据一致性检查，防止发布版本、锁文件、README 和变更记录漂移。

## [1.4.0] - 2026-05-27

### 新增

- 增加 API 错误排查建议，针对鉴权失败、限流、上游 5xx 和 Cloudflare 524 返回更明确的用户提示。
- 增加图片请求默认质量、错误建议和批量部分失败明细的单元测试。
- 增加上游图片流事件适配层，兼容官方 OpenAI Images 流式事件和 OtokAPI `image.generation.*` 事件。
- 增加 `/api/images` 流式路由契约测试，覆盖兼容上游 SSE 到前端稳定事件的映射、多图结果、缺图错误和上游断流。
- 增加受 `ENABLE_RESPONSES_IMAGE_BACKEND` 保护的实验 Responses API 图片后端，显式请求 `imageBackend=responses` 且配置独立 Responses 顶层模型时读取 `image_generation_call.result`。
- Agent capabilities 和 OpenAPI 增加机器可读 `routing_rules`、页面 SSE 元数据、运行态启用后端和任务轮询语义，辅助脚本支持 `--page-sse`、`--agent`、`--job` 显式路由。

### 变更

- 图片生成默认质量从 `auto` 调整为 `high`，前端、Agent API 默认值和 OpenAPI 描述保持一致。
- 页面默认不发送流式请求；用户显式开启流式预览后，单图流式失败会显式展示原始错误和建议，不再自动改用非流式请求。
- 抽取服务端流式图片响应处理，生成和编辑共用同一套 SSE 输出、图片保存、上游协议方言诊断和扣费解析逻辑。
- 运行时能力接口增加实验 Responses API 图片后端开关状态，默认关闭且不影响现有 Images API 路径。
- Agent API、图片接口、脚本和文档中的用户可见错误文案统一为中文。
- Agent 技能文档改为先定位服务地址，再按 `/api/agent/*` 契约调用，避免默认假设服务只在 `localhost:4783`。

### 修复

- 收紧 Responses `image_generation` 结果解析，只有标准 base64 或常见位图 `data:image/...;base64,` payload 会被当作可保存图片。

## [1.3.0] - 2026-05-12

### 新增

- 增加服务端运行时能力接口 `/api/runtime-capabilities`，用于返回流式批处理开关、推荐并发和渠道健康状态。
- 增加运行时并发流式批处理能力与 `OPENAI_MAX_STREAMS_PER_CREDENTIAL`，支持在流式模式下把 `n>1` 拆成多个 `n=1` 任务并发执行。
- 增加前端流式批处理执行链路，支持并发调度、SSE 完成事件聚合、预览图索引映射、用量合并和部分失败提示。
- 生成和编辑表单在服务端允许批处理时支持 `n>1` 开启流式预览，并补充中英文提示文案。
- 增加服务端凭证和渠道失败冷却机制，支持按渠道覆盖冷却窗口。
- 运行时能力接口增加健康凭证和渠道数量及最近失败摘要，用于前端刷新并发窗口。
- 增加流式批处理、运行时环境读取、渠道健康状态和失败分类的单元测试。

### 变更

- 前端提交图片请求前会刷新运行时能力，并按用户自填 API Key 或服务端渠道池选择不同并发窗口。
- 图片请求构造、流式响应处理和访问码重试参数改为可复用流程，批处理和单请求共用同一套错误处理。
- README 与 `.env.example` 补充流式批处理、单凭证并发上限和渠道失败冷却配置说明。
- ESLint 配置显式绑定 Next.js 根目录，TypeScript 配置排除 `dist` 构建产物。

### 修复

- 修正 `sticky` 路由下流式批处理推荐并发被渠道数量放大的问题，避免同一亲和键下突破单个凭证的并发上限。
- 修正服务端渠道池全部冷却时前端仍可能按旧推荐并发继续批处理的问题。
- 修正 OpenAI SDK 将连接错误放在嵌套 `cause` 中时未触发 channel 冷却的问题。
- 兼容上游错误中的 `requestID` 和 `requestId` 字段，并确保公开能力接口不返回上游错误消息。
- 修正访问码弹窗重试只保存表单数据、未保存请求模式和流式参数的问题。

## [1.2.0] - 2026-05-11

### 新增

- 通过 `OPENAI_CHANNEL_N_*` 环境变量支持服务端多渠道 API Key 路由。
- 支持 `sticky`、`round_robin`、`random` 三种服务端凭证路由策略。
- 增加渠道解析、路由选择、有效凭证解析的单元测试。
- 增加仓库执行约束文档 `AGENTS.md`。
- 增加服务端运行时工具测试，覆盖访问码哈希校验、请求来源选择、批次 ID 和图片文件名生成。
- 增加应用日志工具测试，覆盖日志等级规范化、默认等级、无效配置回退和上下文透传。

### 变更

- 统一本地服务默认使用 `4783` 端口启动。
- 抽取服务端运行时工具，复用访问码校验、输出目录和文件名生成逻辑。
- 将服务端请求路径日志收敛为可配置日志等级，生产环境默认只输出警告和错误。
- 缓存日志等级解析结果，减少热路径重复计算。

## [1.1.0] - 2026-05-10

### 新增

- 增加中英文界面文案。
- 增加客户交付打包脚本和部署文档。
- 增加主题控制和面向客户的使用说明。

### 变更

- 针对本地化客户版本优化主界面。
- 固定依赖覆盖版本，提升安装可复现性。

### 修复

- 加强图片请求校验和打包行为。
- 加强生成图片文件访问和路径处理。

## [1.0.0] - 2026-05-09

### 新增

- GPT Image Playground 初始公开版本。
- 支持基于 OpenAI 兼容 Images API 的本地图片生成和编辑流程。
- 增加 Docker 部署支持和多平台启动脚本。

[未发布]: https://github.com/MisonL/visual-journal/compare/v2.5.0...HEAD
[2.5.0]: https://github.com/MisonL/visual-journal/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/MisonL/visual-journal/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/MisonL/visual-journal/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/MisonL/visual-journal/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/MisonL/visual-journal/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/MisonL/visual-journal/compare/v1.4.0...v2.0.0
[1.4.0]: https://github.com/MisonL/visual-journal/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/MisonL/visual-journal/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/MisonL/visual-journal/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/MisonL/visual-journal/compare/dc7c8f5855e80cb9507517b5748c718e7155df52...v1.1.0
[1.0.0]: https://github.com/MisonL/visual-journal/commit/dc7c8f5855e80cb9507517b5748c718e7155df52
