# Telegram 历史互动回填与标识映射

**结论：bot 错过的直接评论有两条可实现的回填路线。** Telegram Desktop 的离线导入可以沿用，但在导出缺少原始频道帖 id 和 username 时需要补解析。另一条路线把登录用户账号的 MTProto 客户端做成独立导出器，只输出频道帖、讨论消息及回复关系等语义元数据，再由 luigi 的 Telegram 扩展规范化并交给通用导入入口。用户登录可以接受时，第二条路线能直接提供原频道帖 id、讨论组与频道的 username、真实有效发送者，数据边界更清楚，建议作为主要方案；第一条保留为无需用户登录的辅助入口。

运行实例已确认 Desktop 导出与 Bot API 的对应关系：转发副本 `50` 背后的原频道帖是 `294`，评论 `51`–`60` 在两个视图中编号相同。它也暴露了两个额外差异：导出没有讨论组和频道的公开 username；Bot API 把频道身份发出的评论 `52` 表示成占位用户 `Channel`，luigi 当前已据此写错了作者。Bot API 没有补拉历史的接口，`getUpdates` 也留不住超过 24 小时的更新。

研究时间：2026-12-21。仓库基线：`main` 的 `482e1ed`。样本为 `ChatExport_2026-12-21/result.json` 及其同目录媒体文件。

## 运行实例核对

2026-12-21 约 21:05（香港时间）只读检查了 `127.0.0.1:8731` 背后的运行容器：读取 SQLite 的 `silo_accounts.cursor`、`silo_posts`、`interactions` 和 `authors`，没有发送 Telegram 请求或修改数据。Telegram 账号是 `telegram:9056413294`（`@hollis_luigi_bot`），最后轮询时间为 21:03:38。

关键结果：

| 项目 | Desktop 导出 | 运行实例保存的 Bot API 事实 |
|---|---|---|
| 原频道帖 | 讨论组自动转发行 `id: 50`，`channel2771961083`，发送时间 `1797845002` | `channel-post:-1002771961083:294`；`https://t.me/his2ndlife/294`；发送时间 `1797844999`，比自动转发早 3 秒 |
| 转发关系 | `reply_to_message_id: 50` | cursor 的 `links` 把 `-1005935775419:50`–`60` 全部指向 `-1002771961083:294`；`threads` 把 `-1005935775419:50` 指向同一频道帖 |
| 直接评论 | `id: 51`–`54`、`56`–`60` | `comment:-1005935775419:51`–`54`、`56`–`60`，九条均已存在，均为 live source page，且各有一个已发送 target |
| 嵌套回复 | `id: 55`，回复 `51` | 没有互动记录，符合忽略规则 |
| 讨论组 URL | 只有名称，没有 username | `https://t.me/h2l_comments/<评论 id>` |
| 用户作者 | 只有 `user520334623` 和显示名 `Yukun Bian` | 作者 native id `520334623`，handle `@HeyHollis`，个人页 `https://t.me/HeyHollis`，已有头像 |
| 频道身份评论 `52` | `from_id: channel2771961083`，名称 `His 2nd Life` | 被记成 `telegram:136817688`，显示名 `Channel`，`@Channel_Bot`，并建了头像作者记录 |

所以这份样本当前的九条直接评论都已经由实时轮询记录，导入这些行时应全部计入“已存在、跳过”。它能验证标识映射和去重，无法验证“新增历史互动”的写入分支；那需要一个 bot 确实错过的测试帖或隔离测试环境。

## MTProto 用户客户端导出路线

用户账号的 MTProto 视图能直接读到 bot 看不到的历史和关系。官方 [Discussion groups](https://core.telegram.org/api/discussion) 说明，频道帖子会自动转发到关联讨论组，该转发帖的线程就是评论区；MTProto 的 [`MessageFwdHeader.channel_post`](https://core.telegram.org/constructor/messageFwdHeader) 保存被转发的原频道帖 id，[`MessageReplyHeader`](https://core.telegram.org/api/threads) 保存直接回复与线程根，消息还带发送者、日期、编辑日期和转发头。因此导出器无需从讨论组消息号猜原频道帖号，也无需依赖 Bot API 的占位 `from` 用户。

### 职责分成三层

1. **独立导出器。** 它持有用户会话与 MTProto 客户端依赖，登录用户账号，只读操作者明确指定的频道和关联讨论组，输出带格式版本的元数据文件。它不依赖 luigi 的数据库、目标解析或投递规则。
2. **Telegram 扩展适配器。** 它把元数据重建为与实时轮询相同的 `Fetched<TelegramItem>`，继续调用 [telegramClassify 与 telegramNormalize](../../src/extensions/telegram.ts#L861-L931)。分类、正文、链接和作者资料规则留在 TypeScript 扩展中。导出器提供事实，扩展负责领域解释。
3. **通用导入入口。** issue #42 设计的 `importObservedItems` 和预览/提交生命周期继续使用：跳过已存在项、应用 blocklist、记录作者与 source page、计算 target、投递并保持轮询游标不变。

### 元数据契约只保留重建观察所需的事实

- 信封字段：格式与版本号、导出时间、原频道和讨论组的带类型 peer id、标题、username。
- 频道帖：原频道内的消息 id、发送时间、正文、entities 或链接；这里的 id 对应实例保存的 `294`。
- 讨论消息：讨论组内的消息 id、发送时间、编辑时间、直接父消息 id、线程根 id、转发来源，以及有效发送者。自动转发副本 `50` 与评论 `51`–`60` 都在这个 id 空间。
- 有效发送者区分 `user`、`channel` 和 `group`，带 native id、显示名和可选 username。频道身份评论直接记作频道发送者，导出格式中不出现 Bot API 的占位用户。
- 会话、auth key、access hash、手机号、联系人、媒体文件和 reactions 都不进入元数据文件。reactions 和历史导入非目标一致；媒体只保留是否有消息及其文字/caption 的语义，不导出媒体字节。

元数据文件是不可信输入。扩展适配器需要校验版本、id 范围、peer 类型和字段形状，并复用预览的 64 MiB 上限。中间格式应描述 Telegram 消息事实，避免直接携带 `NormalizedItem`、`siloItemId` 或 target；这些值由扩展和 core 根据现有规则生成，才能与实时轮询保持一致。

### 可复用的开源客户端

核对日期为 2026-12-21。没有必要自行实现 MTProto；认证密钥协商、加密、数据中心迁移、重连、限流和 TL schema 演进都由成熟客户端承担。

| 项目 | 许可与运行时 | 观察到的状态与适配性 |
|---|---|---|
| [TDLib](https://github.com/tdlib/td) | Boost Software License；C++17，提供 JSON C 接口 | Telegram 团队维护，2026-12 仍活跃。消息模型直接包含历史、线程、回复、转发和有效 sender；`getChatHistory` 与 `getMessageThreadHistory` 可枚举所需内容。跨平台原生库是最稳健的选择；代价是原生依赖、异步授权状态机和本地数据库生命周期。 |
| [teleproto](https://github.com/sanyok12345/teleproto) | MIT；TypeScript，Node 18+ | GramJS 的活跃后继，[GramJS README](https://github.com/gram-js/gramjs) 明确指向它。保留 `getMessages`、历史分页与评论线程调用，适合导出器和 luigi 共用 Node 运行时。它是较新的独立分叉，需要锁版本并验证实际字段。 |
| [gotd/td](https://github.com/gotd/td) | MIT；Go | 活跃的完整 MTProto 客户端，提供分页、重连、2FA 和 FloodWait 处理。定位偏底层，若导出器选择 Go 可直接使用其生成 API。 |
| [gotd/cli（`tg`）](https://github.com/gotd/cli) | MIT；Go 单文件 CLI | 基于 gotd/td，已有用户登录、QR/手机号/2FA、多账号和持久会话。`tg history <peer> --limit N -o json` 可读历史，但当前 JSON 只导出 `id`、`date`、`out`、`from`、`text`、`media`、`reply_to`，缺少原帖转发来源、线程根、编辑时间和 entities；适合作为自建导出器的底座，尚需补充字段和分页契约。详见下文。 |
| [tdl](https://github.com/iyear/tdl) | AGPL-3.0；Go 单文件 CLI | 基于 gotd/td，已有历史、成员和消息 JSON 导出。适合借鉴导出流程或作为独立工具评估；其 JSON 面向下载场景，作为 luigi 稳定契约前需要核对回复、线程和发送者字段。 |
| [Telethon](https://github.com/LonamiWebs/Telethon)、[GramJS](https://github.com/gram-js/gramjs)、[Pyrogram](https://github.com/pyrogram/pyrogram) | 分别为 MIT、MIT、LGPL-3.0；Python 或 TypeScript | 三者的 GitHub 主仓库在核对时均已归档。历史资料和示例仍有参考价值，新导出器应选择持续维护的库或明确确认 Telethon 的后续维护来源。 |

稳健优先可选 TDLib；希望保持单一 TypeScript 运行时可选 teleproto；已有 Go 工具链时 gotd/td 也合适。选择库以后应固定版本或提交，并把客户端输出到 luigi 元数据契约的转换放在导出器里，使更换客户端不影响导入端。

### gotd/cli 的现成能力与缺口

核对的是 [`gotd/cli`](https://github.com/gotd/cli) 的 `main`，提交 `e2a69e5`（2026-12-09）。它的用户登录、多账号、持久会话和 peer 解析已经达到独立导出器所需的账号层能力。[README](https://github.com/gotd/cli/blob/main/README.md) 说明 release 二进制内置应用凭据，支持 QR、手机号验证码和 `TG_PASSWORD` 2FA，也能读取历史并输出稳定 JSON 信封。

当前 `tg history` 的每条 JSON 只有 `id`、`date`、`out`、`from`、`text`、`media`、`reply_to`，定义见 [`history.go`](https://github.com/gotd/cli/blob/e2a69e5add8573587600b7f99b707a7cead7e865/cmd/tg/history.go#L15-L24)，转换见 [`format.go`](https://github.com/gotd/cli/blob/e2a69e5add8573587600b7f99b707a7cead7e865/cmd/tg/format.go#L156-L177)。对 luigi 来说：

- `from` 取自 MTProto 的 `from_id`，普通用户和代表频道发送的消息都能得到有效 peer；这是比 Bot API 占位用户更干净的输入。
- `reply_to` 是直接父消息 id，足以区分回复频道帖副本和回复另一条评论；要把它归到原频道帖，还缺少讨论组副本的 `fwd_from.channel_post` 以及线程根 `reply_to_top_id`。
- `tg history` 只接受 `--limit`，返回最近 N 条，没有起始游标、续传游标或全量导出模式。内部迭代会按 100 条分页，但要作为可恢复的离线导出器，需要显式遍历和检查点。
- `tg history` 只输出纯 `text`，没有 `MessageEntity`，因此锚文本形式的 `text_link` 目标会丢失。媒体消息有 `media` 类型且 `text` 为空，仍能被识别为候选评论；编辑时间 `edit_date` 未导出。
- `tg context` 使用同一个 `historyResult`/`messageItem`，没有补充上述字段。`tg link <peer> <message-id>` 只能为已知消息生成链接，不能从讨论组自动转发副本反查原频道帖。

CLI 的交互式 TUI 内部模型更丰富：[`internal/client/model.go`](https://github.com/gotd/cli/blob/e2a69e5add8573587600b7f99b707a7cead7e865/internal/client/model.go#L124-L164) 已带 `EditDate`、`TopicID`、`Comments` 和 `FwdFrom`，评论线程的打开测试也覆盖了从频道帖到讨论组根消息的关系。其中 `FwdFrom` 只保留显示名，内部包也不能直接被外部 Go 程序导入。因此现成二进制可以验证登录和读取历史，完整元数据包需要在 MIT 许可的源码上新增一个导出命令，或直接用 gotd/td 写薄导出器。后者的契约更可控，前者可以复用已有登录、会话和命令框架。

### gotd/td 本身能满足数据要求

[gotd/td](https://github.com/gotd/td) 暴露完整 MTProto API，导出器可以直接调用 `messages.getHistory` 分页读取频道和讨论组、`messages.getReplies` 读取评论线程，以及 `channels.getFullChannel` 取得关联讨论组信息。原始 `tg.Message` 保留 `FwdFrom.ChannelPost`、`ReplyTo.ReplyToMsgID`、`ReplyTo.ReplyToTopID`、`EditDate`、`Entities`、`Media` 和有效 `FromID`；消息结果同时带 Users 与 Chats，可生成作者显示名与 username。实现 `gotd/cli` 当前 JSON 缺的字段在 gotd/td 层都有。

这些原始类型使用 MTProto 的带类型 id，例如频道 `PeerChannel.ChannelID` 是正整数；导出器应把类型和原始 id 一起写入元数据契约，再让 Telegram 扩展统一转换成 luigi 使用的 Bot API dialog id。协议库已经负责用户/2FA 登录、会话存储、重连和 FloodWait；导出器仍需自行实现历史分页、检查点、字段裁剪和版本化 JSON。它交付的是构建材料，独立导出命令和 luigi 元数据 schema 属于应用代码。

### 安全与运维边界

用户会话是账号级的 bearer credential，持有会话的人可以执行该账号被允许的写操作。工具自身只调用读方法能够约束正常行为，无法缩小会话泄露后的权限。导出器必须作为独立可选工具运行，会话、API hash 和 2FA 密码存放在 luigi 数据目录与仓库之外，限制文件访问并优先加密；不再使用时撤销该 Telegram 登录会话。日志、错误和导出的元数据都不得包含这些凭据或 access hash。

导出范围固定为操作者指定的频道和关联讨论组。用户账号可能看到私聊、其他群组和更多资料，导出器不应列出全部对话、通讯录或电话号码。第三方客户端的使用还可能受 Telegram 限流或账号限制，需要顺序分页、遵守 FloodWait 并保留断点。删除的消息、关闭的评论区、隐藏的转发来源和隐私设置仍会造成缺口，元数据包只代表导出时的可见快照。

### 对 issue #42 的影响

采用这条路线时，Telegram 历史导入的输入契约从“Telegram Desktop 原始 JSON”改为版本化的元数据包，原频道帖 id、username 和有效发送者的解析由导出端解决。通用 `importObservedItems`、Admin/CLI 预览与提交、create-only、blocklist、普通作者/source page/target/投递和轮询游标隔离都可以保留。ADR-0036 和 issue #42 中“只接受 Desktop JSON、不登录 MTProto 用户账号、标识映射延后决定”的部分需要正式修订。

第一版可以只实现一条输入路线。若操作者愿意完成一次用户登录，以元数据包为主要路线更省去 Desktop 的启发式解析；Desktop 导入留作不愿登录用户账号时的辅助入口。无论走哪条路线，历史导入都会跳过已存在的评论 `52`，实时轮询对 `sender_chat` 的优先级修复和已落库错误记录的单独修复仍然需要。该问题已报告为 [issue #52](https://github.com/bianyukun1213/luigi/issues/52)。

## 现有约束

Bot API 通过 [getUpdates](https://core.telegram.org/bots/api#getupdates) 或 webhook 交付更新，[未确认更新最多保留 24 小时](https://core.telegram.org/bots/api#getting-updates)。我核对时的官方方法表没有按消息 id 取单条消息或枚举聊天历史的 Bot API 方法；[本地 Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) 增加的是文件大小、上传路径和 webhook 等能力。源码也直接把 Telegram 的能力标为 `canBackfillHistory: false`，并把超过 24 小时的缺口记入 loss windows：[telegram.ts](../../src/extensions/telegram.ts#L44-L86)、[telegram.ts](../../src/extensions/telegram.ts#L413-L437)。

luigi 当前的实时键都由 Bot API 的 peer id 和消息 id 构成：

- 频道帖：`channel-post:<频道 chat.id>:<原始频道帖 message_id>`，来自 `update.channel_post` 或自动转发的 `forward_origin.message_id`：[telegram.ts](../../src/extensions/telegram.ts#L1047-L1058)、[telegram.ts](../../src/extensions/telegram.ts#L1408-L1421)。
- 评论：`comment:<讨论组 chat.id>:<评论 message_id>`：[telegram.ts](../../src/extensions/telegram.ts#L1061-L1085)。
- 评论的 `siloPermalink` 是评论在讨论组中的链接，`links` 另外加入频道帖 URL 和频道帖正文里的链接：[telegram.ts](../../src/extensions/telegram.ts#L896-L930)。

仓储按 `(siloAccountId, siloItemId)` 唯一记录互动：[repository/interface.ts](../../src/repository/interface.ts#L77-L84)。导入若为同一条评论算出不同的键，就会新增一条重复记录；先导入一个字段不完整的快照，实时轮询之后也会因为键已存在而跳过它。[ADR-0036](../adr/0036-telegram-history-import.md#L28-L39) 因此把导入定义成 create-only，并要求它产生与实时轮询相同的已观察项。

## 导入路径需要隔离的现有行为

普通观察路径会更新已有互动，也会把每次观察当成作者的最新资料。离线旧导出直接复用这两个行为会有副作用：

- **create-only 要在进入普通记录函数之前判断。** `#recordItem` 本身会查找已有互动并继续更新内容、安排重发；作者资料也会单独写回：[pipeline.ts](../../src/core/pipeline.ts#L1376-L1432)、[pipeline.ts](../../src/core/pipeline.ts#L1554-L1599)。通用导入入口需要先按 `(account.id, itemId)` 跳过所有已存在项，再让缺失项进入共享的观察与记录路径。仅靠唯一约束挡不住一次覆盖写。
- **旧导出的稀疏作者资料不能直接覆盖已有作者。** 样本行只有显示名，没有 username、个人页 URL 或头像。现有 `applyAuthorProfile` 会整体替换 `display_name`、`handle`、`profile_url`，缺省的新值写成 NULL，并更新该作者所有 live source page 的快照：[author-profile.ts](../../src/core/author-profile.ts#L122-L131)、[sqlite.ts](../../src/repository/sqlite.ts#L411-L465)。若先由导出记录这个用户，已有 handle 和个人页链接会被清空。导入时应保留已有资料，只在缺失字段上补值，或等之后的普通作者刷新写入；新作者可以先只有显示名。头像的 `undefined` 已经不会清空现有头像，文本资料需要单独处理。
- **预览重校验和实时轮询之间仍可能同时写入。** 两边都可能先查到缺失，再各自创建同一评论；仓储的唯一键会让其中一个失败。导入应按 Telegram account 与实时轮询串行化，或把并发产生的 `UniqueViolationError` 转成“已存在，跳过”，并确保作者资料等旁路写入发生在互动创建成功之后。

## 这份导出实际包含什么

顶层是 `type: "public_supergroup"`、`id: 5935775419` 的单个 Chat。目录中只有 `result.json` 和媒体，没有额外的聊天或消息映射文件。按 issue #42 的分类规则，12 行记录的结果是：

| 类别 | 数量 | 样本消息 id |
|---|---:|---|
| 记录总数 | 12 | `1`、`50`–`60` |
| 服务消息，忽略 | 1 | `1`，`create_channel` |
| 频道帖，作为 silo-post 上下文 | 1 | `50` |
| 频道帖下的直接评论 | 9 | `51`、`52`、`53`、`54`、`56`、`57`、`58`、`59`、`60` |
| 其中用户作者 | 8 | 除 `52` 外 |
| 其中频道作者 | 1 | `52` |
| 其中纯媒体、空正文 | 6 | `53`、`56`、`57`、`58`、`59`、`60` |
| 回复评论的嵌套回复，忽略 | 1 | `55`，回复 `51` |

消息 `50` 同时有 `from_id: "channel2771961083"` 和 `forwarded_from_id: "channel2771961083"`。消息 `52` 有相同的频道发送者，却没有 `forwarded_from_id`，并回复 `50`；它是频道身份发出的直接评论。分类时可用自动转发字段和回复关系交叉确认，单看 `from_id` 会混淆这两类。

样本的字段集合也没有保存原始频道帖 id：`50` 的 `id`、`reply_to_message_id` 所指向的都是讨论组这一聊天里的消息 id。官方 [导出 schema](https://core.telegram.org/import-export#message) 同样把消息 `id` 定义为“inside this chat”，`reply_to_message_id` 是原消息在该聊天中的 id；实际的 Desktop 版本还输出了 schema 没列出的 `forwarded_from_id`，它只给出频道 peer id。

## 哪些标识可以直接换算

Telegram 官方专门说明了 [Bot API dialog IDs](https://core.telegram.org/api/bots/ids#supergroup-channel-ids)。超群组和频道共用一个正整数序列；转成 Bot API dialog id 的公式是 `-(1000000000000 + raw_id)`。用户 id 在两个 API 中相同：[Bot API dialog IDs](https://core.telegram.org/api/bots/ids#user-ids)。据此，这份样本应得到：

| 导出中的值 | Bot API / luigi 中的值 |
|---|---|
| 顶层讨论组 `id: 5935775419` | `chat.id = -1005935775419` |
| 用户 `user520334623` | `from.id = 520334623`；作者身份 `telegram:520334623`；作者 native id `"520334623"` |
| 频道 `channel2771961083` | `sender_chat.id = -1002771961083`；作者身份 `telegram:channel:-1002771961083` |
| 评论 `id: 51`，回复频道帖 `50` | 讨论组内 `message_id = 51`，直接父消息 `message_id = 50` |
| 上述评论的 luigi 键 | `comment:-1005935775419:51` |

用户作者和频道作者在现有规范化中的处理不同：用户使用 `telegram:<user id>` 并写入共享作者记录；频道作者使用 `telegram:channel:<负的频道 id>`，目前不写共享作者记录。见 [telegram.ts](../../src/extensions/telegram.ts#L1628-L1650)。

账号参数表达的是接收实时更新的那个 bot。扩展用 `getMe` 返回的 bot 用户 id 生成 `telegram:<id>`：[telegram.ts](../../src/extensions/telegram.ts#L387-L403)。导出文件没有 bot 账号，导出者自己的用户 id 只出现在其发出的消息里。因此导入绑定到一个已连接的 Telegram silo account，导出侧作者由每条消息的 `from_id` 决定。

评论的稳定键依赖讨论组 chat id 和评论 message id。运行实例已确认样本中两者与导出 `51`–`60` 一致，同一条评论的导入键与实时键都是上面的 `comment:-1005935775419:51`。实现时仍应用这组运行数据做夹具，防止以后把频道帖 id 或讨论组内部 id 混入评论键。

username 也需要从账号侧解析。导出只有聊天名称和数字 id；实时观察得到讨论组 username `h2l_comments`、频道 username `his2ndlife`，因此现有代码生成的评论和频道帖 permalink 是公开链接。只拿原始 JSON 时，代码会退回 `https://t.me/c/<internal>/<id>`。两种链接在 luigi 的 canonicalizer 中仍是不同键，导入器应从已连接 bot 的 `getChat` 或已有实时记录补齐 username，确保新导入互动的 `siloPermalink`、`reply-to` 链接与实时规范化一致。

## 频道帖的原始 message id：本例已确认，通用解析仍需保留

行 `50` 是频道帖在讨论组中的[自动转发副本](https://core.telegram.org/api/discussion#channel-comments)。实时处理频道帖时，luigi 用原频道 chat id 和原频道帖 message id；处理评论时，则从 `forward_origin.message_id` 或已保存的频道帖映射取得这个原始 id。导出只给出原频道 peer id，没有给出原始 message id。运行实例的 cursor `posts` 和 `silo_posts` 已确认本例的原帖是 `294`，自动转发消息是 `50`。

把这个行的 `50` 直接当作原频道帖 id，会同时带来两个问题：

1. 频道帖上下文的 `channel-post:` 键可能偏离实时值。它影响 silo post 记录，也可能让同一频道帖拥有两套上下文。
2. 评论的 `reply-to` URL 会由 `https://t.me/c/2771961083/<原频道帖 id>` 生成。原始 id 错了，reply-to 链接、基于该链接的 target 和 syndication mapping 都会错。频道帖正文中的链接仍可能单独解析出目标，所以这类错误可能静默存在，验收时要直接断言 reply-to 链接。

评论自己的 `comment:` 键不包含频道帖 id，因此“先按正确讨论组 id 和评论 id 建互动”在去重层面是稳定的；完整正确性仍要求 commit 前解析出正确频道帖。官方[消息链接规则](https://core.telegram.org/api/links#message-links) 也区分了频道帖的 `id` 与评论参数 `?comment=<讨论组中的评论 id>`。

## 实时作者归属暴露的独立问题

Bot API 的 [Message](https://core.telegram.org/bots/api#message) 文档说明：消息以某个聊天的名义发出时，真实发送者在 `sender_chat`；兼容字段 `from` 会是一个占位用户。运行数据正符合这一点：评论 `52` 的 `sender_chat` 是频道，`from` 却是用户 id `136817688`、名称 `Channel` 的占位账号。现有 `telegramAuthorIdentity`、`telegramAuthorProfile` 和 `telegramAuthorNativeId` 都优先采用 `from`：[telegram.ts](../../src/extensions/telegram.ts#L1628-L1680)。这已经造成一个错误作者记录及其头像，评论 `52` 的公开 source page 和已发送 Webmention 也采用了该错误归属。

规范化应在存在 `sender_chat` 时用它决定作者身份和资料，再回退到 `from`。这样频道身份评论会映射成导出所表达的作者 `telegram:channel:-1002771961083`，也不会把 `Channel` 占位用户当作真人写入共享作者表。修复实时路径不会自动修正已保存的 `comment:-1005935775419:52`；历史导入明确跳过已存在项，这一行还需要单独的、可审计的数据修复。应先修规范化并加回归测试，再处理现存记录，避免后续编辑或新评论继续写错。

## Desktop 路线的补法

### 1. 按 issue #42 导入 Telegram Desktop JSON

这是最贴合现有模型、也最容易控制权限的办法。操作者导出链接讨论组的单聊 JSON，先预览，再提交；实现解析频道帖、直接评论和作者，复用普通的 blocklist、作者记录、source page、target 和投递路径。导入不推进 `getUpdates` 的 offset，也不改最后轮询时间或 loss windows。[ADR-0036](../adr/0036-telegram-history-import.md#L19-L59) 和 [issue #42](https://github.com/bianyukun1213/luigi/issues/42) 已确定这些规则。

导入后，历史上缺失的评论会按普通规则建立 source page 和 target，并向目标发出 Webmention。预览必须把这一步显示清楚；已经存在的实时互动保持原样，重复导入也不会再次入队。

### 2. 先解析原始频道帖，建议按这个顺序

1. **匹配 luigi 已保存的频道帖。** 如果 bot 曾经看到过原频道帖或自动转发，`silo_posts` 中已有 `channel-post:<频道 chat.id>:<原始 id>`，可用频道 id、正文和发布时间匹配导出的第 `50` 行。这覆盖“bot 运行过，后来漏了评论”的常见情况，无需额外 Telegram 请求，也没有猜测。
2. **用 bot 读取自动转发的原始来源。** Bot API 的 [`forwardMessage`](https://core.telegram.org/bots/api#forwardmessage) 会返回发送后的 [Message](https://core.telegram.org/bots/api#message)，转发消息的 [`forward_origin`](https://core.telegram.org/bots/api#messageoriginchannel) 在来源为频道时包含原频道 `chat.id` 和原 `message_id`。可以让 bot 把讨论组中的自动转发 `message_id = 50` 临时转发到只有 bot 和操作者可见的私有归档聊天，读取返回值后删除临时消息。官方文档明确说明 [MessageOriginChannel](https://core.telegram.org/bots/api#messageoriginchannel) 的 `message_id` 是原频道内的消息 id。
   
   这条路线仍需一次真实测试确认两点：bot 能否按讨论组消息 id 转发它没有通过 update 收到的旧消息；转发自动转发副本后，返回的 `forward_origin` 是否仍是原频道帖。官方文档还明确禁止转发受保护内容。确认可行后再把它做成导入预览的解析步骤，并把失败转成要求操作者提供链接的明确提示。
3. **让操作者给出频道帖链接。** 每个自动转发行对应一个原帖链接，例如 `https://t.me/<channel>/<postId>` 或 `https://t.me/c/<channel>/<postId>`。按官方[消息链接规则](https://core.telegram.org/api/links#message-links) 解析出原帖 id 和可选 username。这条路可靠、可审计，适合帖子数量少或前两种方式不可用的情况；它会扩展当前的“只提交原始 JSON”输入契约，因此应先明确这是预览阶段的人工映射。
4. **把用户会话作为独立元数据导出器。** MTProto 的 [`messages.getHistory`](https://core.telegram.org/method/messages.getHistory) 可以按 peer 拉取历史，但仅用户账号可用；讨论组服务端把自动转发的原帖信息放在 `MessageFwdHeader.channel_post`，见 [Discussion groups](https://core.telegram.org/api/discussion#channel-comments)。把这条路线扩展成独立的元数据包后，Desktop 导出不再是必要条件；上面的“MTProto 用户客户端导出路线”描述了完整边界。若只为 Desktop 导出补解原频道帖，才需要继续执行这里的人工链接或 bot 探测步骤。

MTProto 的 [MessageFwdHeader](https://core.telegram.org/constructor/messageFwdHeader) 把 `channel_post` 定义为“被转发的频道消息 id”。用它读取自动转发行时仍需和导出消息对齐，例如按讨论组消息 id、日期和正文配对；解析失败的行应报告出来。

`channels.getMessages` 也允许 bot 调用，但输入是已知的消息 id 列表，[方法文档](https://core.telegram.org/method/channels.getMessages) 没有提供历史枚举。它不能单靠自身发现漏掉的评论。

### 3. 不适合作为长期补法的路径

`getUpdates` 可以在 bot 没有确认旧 offset、且更新还在 24 小时保留期内时重新交付；luigi 的正常轮询会推进 offset，Telegram 不会为更早的评论重新生成更新。本地 Bot API server 沿用同一套更新和历史能力，也不能补出 bot 错过的消息。MTProto 用户会话能读完整历史，代价是新增一套账号权限和凭证，应放在 luigi 服务之外。

## 建议的下一步

先把两条路线的取舍落到 issue #42 和 ADR-0036：接受用户登录时，以独立导出器的元数据包为主输入，并定义版本化 schema 和 Telegram 扩展适配器；不接受时，继续 Desktop JSON 路线并实现 `resolveOriginalChannelPosts(export, account)`。Desktop 解析失败时应阻止提交。导出器与适配器都需要用这次运行实例做契约夹具：讨论组 `chat.id` 为 `-1005935775419`、username 为 `h2l_comments`，评论键为 `comment:-1005935775419:51` 等九条，原频道帖键为 `channel-post:-1002771961083:294`、URL 为 `https://t.me/his2ndlife/294`，媒体空正文保持为空。

实现顺序上，先修复 `sender_chat` 优先的作者归属，让评论 `52` 的规范化结果与导出作者一致，再单独修复已落库的错误记录。MTProto 导出器在得到明确授权并通过方案评审前只做接口设计，不登录账号。适配器完成后固定一份不含会话的开发夹具，验证分类、标识和作者与实时观察一致；调用真实用户账号的集成验证放在隔离测试环境。

## 一手来源

- [Telegram Bot API](https://core.telegram.org/bots/api)：Updates 保留期、getUpdates、Message、MessageOriginChannel、forwardMessage、getChat、本地 Bot API server。
- [Telegram Bot API dialog IDs](https://core.telegram.org/api/bots/ids)：用户、超群组和频道的数值转换。
- [Telegram Data Export Schema](https://core.telegram.org/import-export)：单聊 JSON 的 Chat、Message、回复 id 和转发字段。
- [Discussion groups](https://core.telegram.org/api/discussion) 与 [Message links](https://core.telegram.org/api/links#message-links)：自动转发、评论线程和原帖/评论链接的区别。
- [messages.getHistory](https://core.telegram.org/method/messages.getHistory)、[MessageFwdHeader](https://core.telegram.org/constructor/messageFwdHeader)、[messages.getDiscussionMessage](https://core.telegram.org/method/messages.getDiscussionMessage)、[channels.getMessages](https://core.telegram.org/method/channels.getMessages)：用户历史里的原帖字段、用户历史的可用性和 bot 按 id 取消息的限制。
- 客户端项目：[TDLib](https://github.com/tdlib/td)、[teleproto](https://github.com/sanyok12345/teleproto)、[gotd/td](https://github.com/gotd/td)、[tdl](https://github.com/iyear/tdl)、[Telethon](https://github.com/LonamiWebs/Telethon)、[GramJS](https://github.com/gram-js/gramjs)、[Pyrogram](https://github.com/pyrogram/pyrogram)。许可、运行时和维护状态来自各自仓库在 2026-12-21 的 README、许可文件和仓库元数据。
- [ADR-0036](../adr/0036-telegram-history-import.md)、[issue #42](https://github.com/bianyukun1213/luigi/issues/42)、[issue #52](https://github.com/bianyukun1213/luigi/issues/52)、[telegram.ts](../../src/extensions/telegram.ts)、本机样本 `ChatExport_2026-12-21/result.json`，以及 2026-12-21 的运行实例只读核对。
