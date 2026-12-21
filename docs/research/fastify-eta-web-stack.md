# Luigi 改用 Fastify + Eta 的可行性研究

**结论：可行，建议做。** Fastify 能接管手写的路由、请求解析、响应与错误处理，Eta 能把管理页的 HTML 拼接变成带自动转义的模板；按“先迁移 HTTP 层，再迁移模板”两步做，回归范围最清楚。收益主要是少维护一层通用 HTTP 胶水、页面更好读；净减少的代码量有限，测试也需要继续覆盖业务行为。建议接受 Fastify 的 404、标准错误体和 1 MiB 请求体上限，兼容代码集中在鉴权、OAuth 流程和公开 source page 的 ETag 语义上。

研究时间：2026-12-21。仓库基线：`main` 的 `ab6c54b`。外部行为在仓库外的临时目录实测，环境为 Node v24.18.0，版本为 Fastify **5.12.10**、Eta **4.6.1**、`@fastify/cookie` **11.1.6**、`@fastify/formbody` **9.0.2**；同时核对了 `@fastify/view` 12.0.1 和 `@fastify/etag` 6.2.2。当前 `package.json` 要求 Node >=24，两个框架的 Node 下限都满足。

## 当前实现与规模

| 模块 | 规模 | 负责的内容 |
|---|---:|---|
| [`src/http/http-server.ts`](../../src/http/http-server.ts) | 252 行 | `node:http` 监听器、手工路径匹配、source page GET/HEAD、强 ETag 与 304、文本响应 |
| [`src/http/admin.ts`](../../src/http/admin.ts) | 1,396 行 | 约 25 个管理端路径：路由分派、鉴权、Cookie、JSON/表单/查询解析、校验、错误映射、OAuth 回调、HTML/JSON/文本/重定向响应 |
| [`src/http/admin-views.ts`](../../src/http/admin-views.ts) | 978 行 | 管理页视图数据、时间/原因格式化，以及用字符串拼接生成的 HTML、CSS 和脚本 |
| [`src/core/source-page.ts`](../../src/core/source-page.ts) | 330 行 | 带 microformats2 语义的公开 source page，以及内容哈希 ETag |

管理端已经有不少好基础：业务操作集中在 `Pipeline` 和仓储里，视图函数是纯函数，鉴权使用 `timingSafeEqual`，source page 的 200/410/304 行为也有明确测试。要替换的是外围通用机制。`http-server.ts` 先匹配 `/i/…`，再把其余请求交给 `AdminSurface.handle`；这一步由 Fastify 的监听器、路由和插件替代。

测试规模说明了收益边界：`src/http/` 的 11 个测试文件有 **98 个用例、约 7,850 行**，整个仓库有 **1,045 个用例、约 64,300 行测试**。另外有 27 个其他测试文件会启动服务、访问管理端或直接构造旧监听器。多数 HTTP 用例验证的是唤醒任务、投递、阻止列表、OAuth、持久化等产品行为；这些行为在替换框架后仍然需要验证。

## 建议的目标结构

1. **用一个 Fastify 应用构造器取代自建分派。** 导出 `buildHttpApp(options)`，由它注册插件、路由和错误处理。`LuigiHttpServer` 可以缩成一个很小的生命周期适配器，继续提供 `start()` 返回实际绑定地址、幂等 `close()`、关闭现有连接；`ConfiguredService` 和测试夹具可以沿用现有接口。这样 `listen`/`close` 用 Fastify，`address` 仍满足现有的 `BoundAddress` 约定。
2. **Cookie 和表单解析交给官方插件。** 在根作用域先注册 `@fastify/cookie` 和 `@fastify/formbody`，鉴权钩子直接读 `request.cookies`，设置 Cookie 用 `reply.setCookie('luigi_admin', token, { httpOnly: true, sameSite: 'strict', path: adminRoot })`。token 的比较逻辑继续由 Luigi 自己负责。
3. **管理端按前缀注册，公开与受保护的路由分层。** 用 `adminRootPath(basePath)` 算出的前缀注册子插件。OAuth 回调放在公开子插件；其余管理路由放在另一个同前缀的私有子插件，用 `onRequest` 钩子做鉴权。Fastify 的插件封装、动态前缀和“先公开回调、后私有路由”的组合在空前缀和 `/luigi` 前缀下都已实测可行。根路径 `GET ?token=…` 的浏览器登录入口单独处理：校验 query token，写 Cookie，再 `reply.redirect(..., 302)`。
4. **鉴权放在 `onRequest`。** Fastify 的请求顺序是 `onRequest → 解析请求体 → 校验 → preHandler → handler`；`preHandler` 做鉴权时，未登录的畸形 JSON 请求会先得到 400/413。当前管理端先查鉴权；保持这一顺序可避免未认证请求进入解析器、校验器和业务代码。
5. **只给 JSON API 加输入 schema。** 用 Fastify 自带的 Ajv 校验必填字段、字符串、布尔、枚举和对象形状，配合 `pattern: '\\S'` 拒绝纯空白字符串；真正去除首尾空格和格式校验仍留在处理函数或领域层。HTML 表单校验失败要继续返回 400 HTML 并回填已提交值，这类路由适合保留命令式校验。响应继续返回普通对象，让 Fastify 序列化；额外写响应 schema 会重复现有 TypeScript 类型，收益有限。
6. **继续使用现有日志器。** 给 Fastify 传 `logger: false`，在自定义错误处理中调用现有 Winston 日志器。Fastify 内置日志器使用 Pino；启用后，请求日志会与项目现有日志格式、轮转和脱敏策略并行，增加维护面。
7. **直接用 `new Eta({ views, cache })` 渲染。** `views` 指向 `src/http/templates`，模板使用 Eta 原生 layout/include；`<%= %>` 输出转义值，`<%~ %>` 只接收 Eta 自己生成的片段（layout body、include 的 HTML）。管理页、表单和 OAuth 结果页共用 layout。模板放在 `src/` 下，现有 Dockerfile 的 `COPY src ./src` 已会带上；Eta 默认转义开启。Eta 可用 `cache: process.env.NODE_ENV === 'production'`，Docker 已设置该变量；缓存的是编译后的模板函数，每次渲染仍按当前数据生成 HTML。
8. **source page 的路由改由 Fastify 注册，渲染先保留。** 注册 GET `/i/:opaqueId`，有 `basePath` 时再注册一份带前缀的 GET；共用一个处理函数。处理函数继续校验解码后的 id 非空且不含斜杠，返回存储页面的 200/410，使用页面自带的 `etag`，`If-None-Match` 匹配时先设置 ETag 再 `reply.code(304).send()`。Fastify 核心保留手动 ETag，GET 和自动 HEAD 的条件处理都已验证。Eta 可以之后用于 source page 的 HTML 壳，放在独立的第三阶段。

`@fastify/view` 12.0.1 可以给 Fastify 加上 `reply.view()`，也已验证兼容 Eta。这里只有一个模板引擎，管理页的渲染函数还能脱离请求对象做纯测试，直接实例化 Eta 更简单，也少一个依赖。`@fastify/static` 只有在把现有内联 CSS/JS 抽成文件时才需要；现在可以继续内联。

## 采用 Fastify 后的实际差异

| 方面 | 当前 Luigi | Fastify 的默认行为 / 迁移后的选择 |
|---|---|---|
| 不支持的方法 | 已有路径上的错误方法返回 405，带 `Allow`；POST-only 路径的 HEAD 也是 405 | 默认返回 404，不带 `Allow`；GET 自动生成 HEAD，POST-only 路径的 HEAD 得到 404。要保留 405 需在 `setNotFoundHandler` 里反查路由并生成 `Allow`，等于重新实现一层路由策略。**建议接受 404，删除 `Allow` 断言。** |
| 未知路径 | 管理 API 返回 `{error:'not found'}`，其他路径多为纯文本 `not found` | 默认 404 为 `{statusCode:404,error:'Not Found',message:'Route GET:/… not found'}`，所有路径统一 JSON。**建议接受。** |
| 错误响应 | 400/401/404/409/500 均为 `{error: message}` | 解析、校验和框架错误使用 `{statusCode, code?, error, message}`；校验错误还有 `validation` 信息。**建议统一采用这套标准形状**，同时更新 CLI 的错误提取和文档。 |
| 意外 500 | 记录完整错误，返回通用的 `internal server error` | **Fastify 默认会把 `error.message` 原样返回，包括 500。** 必须保留自定义 `setErrorHandler`：记录完整错误，向客户端返回通用 500；只回传白名单内的主动 4xx 文案。 |
| JSON 请求体 | 手工读取任意字节后 `JSON.parse`；空字符串视为 `{}`；`readJsonBody` 再要求普通对象 | 只解析带 JSON `Content-Type` 的请求。带 `application/json` 的零字节请求返回 400 `FST_ERR_CTP_EMPTY_JSON_BODY`；无请求体且无 `Content-Type` 时处理函数收到的 `request.body` 为 `undefined`；`{}` 正常。数组、标量、`null` 会被 JSON 解析器接受，交给对象 schema 拒绝。 |
| 请求体上限 | 所有管理端 JSON 和表单统一为十进制 **1,000,000** 字节 | 全局默认 **1,048,576** 字节（1 MiB），表单插件也继承该上限；超限 413 `FST_ERR_CTP_BODY_TOO_LARGE`。**建议接受 1 MiB 并更新边界测试**；如部署需要原上限，在 Fastify 构造选项写 `bodyLimit: 1_000_000` 即可。 |
| JSON schema 校验 | 手写 `requireString`、`readForce` 和异常映射；只接受真正的布尔值；忽略多余字段 | Ajv 默认开启 `coerceTypes: 'array'`，实测会把 `{"force":"true"}`、`{"force":1}` 当作 true，也会把数字转成字符串，并用默认值满足 `required`。**建议用 `ajv.customOptions.coerceTypes: false` 关闭转换**；`additionalProperties: false` 会去掉多余字段（`removeAdditional: true` 的效果），字段可空性用 JSON Schema 类型表达。 |
| URL 编码表单 | 任意字节按 `URLSearchParams` 解析；重复字段取第一个值 | `@fastify/formbody` 只解析 `application/x-www-form-urlencoded`；无表单 `Content-Type` 的非空请求 415；无请求体得到 `undefined`；重复字段变成数组。**读取表单字段时封装一个取首值的函数**，空请求体按 `{}` 处理；`force=on` 的布尔语义继续由应用负责。 |
| HEAD | 每个手写分支判断 `method === 'HEAD'` 并省略正文 | 每个 GET 自动获得 HEAD，保留状态、类型和 `content-length`，正文为空；显式注册 GET 后再注册 HEAD 会报重复路由。**删除手写 HEAD 分支。** |
| ETag / 304 | `sourcePageEtag(html)` 生成基于实际 UTF-8 字节的强 ETag；`ifNoneMatchMatches` 支持列表、`*` 和 GET/HEAD 的弱比较 | Fastify 核心不生成 ETag，也不自动处理 `If-None-Match`，会原样保留手动设置的强 ETag。继续使用现有的匹配函数；304 必须调用 `.send()` 且传空负载。**不要用 `@fastify/etag` 替换页面语义**：在指定版本组合中，自动 HEAD 加匹配条件头出现了 304 却带 `content-type: application/json` 和 `content-length: 103` 的异常（GET 正常，真实 HTTP 与 inject 都能复现）；直接条件处理已验证正常。 |
| 重定向 | 手写 `writeHead(303/302, {location, 'content-length':'0'})` | `reply.redirect(location, 303)` 会得到 303、`Location`、空正文和 `content-length: 0`；默认码是 302。浏览器表单的 302 登录跳转与 303 表单提交跳转保持不变。 |
| 路径参数/查询 | 正则匹配后 `decodeURIComponent`；重复 `scope` 用 `getAll`，只有恰好一个 `all` 才生效 | Fastify 路由参数由路由层解码，畸形编码的状态与错误体要用现有用例固定；查询参数由内置解析器处理，重复键会成为数组。现有的业务分支需按新类型收窄；`interactions?scope=…` 的“取一个值”规则可以在处理函数里明确写出来。 |
| 鉴权范围 | 前缀命中管理端后先鉴权，未知管理路径也会先得到 401 或 404 | 不存在的路径直接走 404，作用域内的 `onRequest` 不会保护未匹配路径。需要一致的管理端边界时，可在管理子插件设置 `setNotFoundHandler` 或更早的钩子；按“已知路由严格鉴权、未知路径 404”也说得通，测试需明确选择。 |
| 启动与关闭 | 自建类处理重复启动、绑定失败清理、幂等关闭、强制断开连接 | `app.listen({ host, port: 0 })`、`app.server.address()`、`app.close()` 可用；保留一个薄生命周期适配器，继续满足 `BoundAddress` 和现有 stop 顺序。绑定失败后的清理和强制断开连接要有独立回归测试。 |
| 日志 | 自己的 Logger、事件字段和脱敏规则 | `logger: false` + 现有 Logger；框架错误处理里记录一次，避免重复日志。 |

### 对截图里三项判断的核对

- **默认上限 1,048,576 字节：正确。** Luigi 当前上限是 1,000,000，两者相差 48,576 字节。
- **Fastify 默认拒绝空请求体：只对选用了 JSON Content-Type 的请求成立。** `application/json` + 零字节会被拒绝；完全没有 `Content-Type`、也没有字节的请求仍会进入处理函数并得到 `undefined`；`{}` 正常。当前任务触发测试同时接受无请求体、空字符串、`{}`、`false`、`true`。迁移到默认解析器时，只有“显式 JSON Content-Type + 空字符串”这一种形态需要改为 400；不用为了它自定义 JSON 解析器。
- **测试需要配合解析器与上限调整：正确，但幅度很小。** 一处任务体用例、几处方法和错误体断言、一个上限测试是主要改动；业务用例保留。

任务触发路由还有一个 schema 细节：对象 `body` schema 会把“没有请求体、`request.body === undefined`”判为 400，导致 CLI 目前合法的无体触发失败。给该路由加 schema 时，用 `preValidation` 把 `undefined` 归一成 `{}` 再校验；也可以只在这条路由保留 `readForce(request.body ?? {})` 的几行检查，不声明 body schema。两种做法都能保住无体和 `{}` 两种触发方式。

## 需要改动的仓库位置

| 位置 | 改动 |
|---|---|
| [`package.json`](../../package.json)、锁文件 | 增加 `fastify`、`eta`、`@fastify/cookie`、`@fastify/formbody`（实施时重新确认当时稳定版）；`@fastify/view` 可选。 |
| [`src/http/http-server.ts`](../../src/http/http-server.ts) 及新应用构造文件 | 用 Fastify 应用替换 `createServer` 内嵌分派、手工路径正则和响应辅助函数。保留 `BoundAddress`、`start()`/`close()` 外形，内部改成 Fastify；`SourcePageRenderer` 接口不变。 |
| [`src/http/admin.ts`](../../src/http/admin.ts) 的 `handle`、`#route` 和响应辅助区 | 把 `if (pathname === …)` 分派改成路由注册。删除 `readBodyText`、`readJsonValue`、`readJsonBody`、`requireString`、`readForce`、`requireQueryString`、`sendBody`、`sendText`、`sendHtml`、`sendJson`、`methodNotAllowed` 及对应的 IncomingMessage/ServerResponse 逻辑。保留 `#triggerTask`、重定向流程状态、账号/交互视图组装、领域错误到 HTTP 状态的映射。`callbackPage` 移到 Eta 模板。 |
| [`src/http/admin-views.ts`](../../src/http/admin-views.ts) 和新的 `src/http/templates/*.eta` | HTML 结构和循环/条件进入模板，TypeScript 只产出数据、展示文本和路径。`escapeDisplayText` 这类为手工拼接服务的辅助函数可删除；`describeTargetReason`、`formatInterval` 等业务展示逻辑保留。先保留 `renderXxxPage` 名称作为很薄的“取数据并调用 Eta”包装，调用方改动最小。 |
| [`src/http/admin.ts`](../../src/http/admin.ts#L1138-L1225) 的文件末尾工具区 | 解析与校验的大段工具由框架/插件/schema替代，只留下取表单首值、任务 `force`、通知码等应用规则。 |
| [`src/cli.ts`](../../src/cli.ts#L421-L428) | `AdminClient` 读取新错误体中的 `message`（可取 `payload.message`）。服务端统一后可以删除旧的 `payload.error` 分支。 |
| [`src/core/source-page.ts`](../../src/core/source-page.ts) | 第一阶段不改。它继续生成精确字节、microformats2 属性，并用 `sourcePageEtag` 生成验证器。第三阶段若迁 Eta，模板由 core 拥有或由 core 注入渲染函数，保留目标解析和微格式语义决策在 TypeScript。 |
| [`src/service/service.ts`](../../src/service/service.ts#L328-L360) | 若保留 `LuigiHttpServer` 外形，只需改其内部实现和构造参数；`ConfiguredService.address`、启动时先绑定端口的顺序不变。 |
| [`Dockerfile`](../../Dockerfile#L9-L12) | 模板放到 `src/` 下时无需改动。模板若放到顶层目录，要同步镜像复制规则和运行时路径。 |
| [`docs/deployment.md`](../../docs/deployment.md#L530-L600)、[`docs/deployment.md`](../../docs/deployment.md#L942-L971) | 把 405、`{error:…}`、1,000,000 等已改变的契约改为新行为；其他页面和部署说明跟着检查。 |

## 测试能精简到什么程度

**能减，但有限；大头仍是业务回归。** 框架自带的路由、HEAD、解析、校验和 Cookie 序列化减少了需要验证的通用机制，因此可以删掉或缩短重复的 HTTP 断言。预计是“少数整个用例消失、若干用例变短”，净减几百行量级；把 98 个 HTTP 用例砍掉一半会丢掉大量产品覆盖。

| 处理方式 | 具体内容 |
|---|---|
| 可直接删除或大幅缩短 | 路由错误方法返回 405、检查 `Allow` 头的多组循环（任务触发、作者 API、阻止列表 API/UI、投递重发）；反复检查 HEAD 正文为空；对畸形 JSON、非对象 JSON、错误字段类型的纯解析器断言（schema 与 Fastify 已有专门测试，保留一个本项目冒烟即可）；“JSON Content-Type + 空串也是合法任务体”这一种旧写法；手工 Cookie 解析边界。 |
| 改断言后保留行为 | 上限边界改成 1,048,576/1,048,577，或显式保留 1,000,000；任务体接受形态去掉显式空 JSON；400/401/404/409/413/500 的 `error` 对象改读 `statusCode` / `error` / `message`；错误方法改断言 404；新 500 脱敏测试。 |
| 随 Eta 重写 | [`admin-views.test.ts`](../../src/http/admin-views.test.ts)、[`tasks-views.test.ts`](../../src/http/tasks-views.test.ts)、[`admin-time-formatting.test.ts`](../../src/http/admin-time-formatting.test.ts) 里对渲染函数和原始 HTML 的断言。把逐字匹配空白、紧邻标签、脚本位置等改成 DOM/属性/文本断言；`admin-time-formatting.test.ts` 里用 `vm` 执行共享脚本的行为测试继续保留。转义和 token 不泄漏测试必须保留，并可集中成一组恶意输入用例。 |
| 原样保留的核心场景 | 401 和 Cookie 属性、OAuth 登录/回调/状态、任务唤醒与合并、阻止列表读写/通知/回填、交互与投递状态、source page 的 200/410/304/强 ETag、子目录前缀和反向代理路径、持久化及重启、生命周期日志。 |
| 新测试工具 | Fastify `inject()` 可以在不监听端口的情况下跑路由、Cookie、表单、HEAD、自动解析，适合新增的路由层测试和把纯管理端用例从真实 socket 解耦。启动绑定、实际端口、关闭后不可访问、子目录入口和后台服务集成继续用现有 `running-service.ts` 与真实 HTTP。`inject` 不触发 `onListen`，也不覆盖真实 socket 行为。 |

旧的 `running-service.ts` 不需要整体改写；它同时承担真实服务、SQLite、后台循环与 CLI 的集成职责。换掉监听器后，测试辅助函数基本可原样使用，改的是协议断言和直接构造监听器的地方。

## 主要风险与对应做法

- **默认 500 泄漏内部信息。** Fastify 默认错误处理会回显 `error.message`；自定义错误处理是必做项，保留“记录完整错误、客户端只见通用 500”。不要把未经验证的领域错误统一透传。
- **鉴权顺序退化。** 用 `onRequest`；为“无凭证 + 畸形 JSON/超大请求体”保留测试，期望 401，验证解析器在校验前没有执行。
- **把通用 ETag 插件当作 source page 的替代。** 现有强 ETag 覆盖最终字节，并被大量领域测试和条件请求依赖。保留 `page.etag` 和匹配函数；直接操作 Fastify reply 的 ETag/304 已被实测支持。若以后想使用 `@fastify/etag`，先补真实 HTTP 的 HEAD/304 回归。
- **模板转义误用。** 保持 `<%= %>` 输出所有外部文本和属性；`<%~ %>` 只接收 layout body、include 和静态受信任内容。Eta 不会校验 URL、脚本或 CSS 上下文，链接与属性构造仍要按上下文处理。
- **模板没有静态类型检查。** `eta.render<T>` 只约束调用时传入的数据；模板里拼错变量要等到渲染才报错。保留少量按页面渲染的纯函数包装和测试，必要时让包装函数的参数类型成为视图模型契约。
- **模板打包遗漏。** 模板放在 `src/http/templates`，使用 `import.meta.dirname` 计算绝对路径；Docker 已复制 `src`。新增第三方模板目录或改用构建输出时，要在镜像/部署测试里实际请求一个页面。
- **默认校验比当前宽松。** 若接受 Ajv 的类型转换，`"true"`、`1`、数字型字符串会被接受；若想保留严格 JSON 类型，用 `ajv.customOptions.coerceTypes: false`。这是配置选择，无需恢复手写类型判断。

## 推荐实施顺序

1. **先只迁 Fastify。** 保留 `admin-views.ts` 的字符串渲染器，路由、解析、校验、错误、鉴权、ETag 全部改走 Fastify；接受 404、标准错误体和默认 1 MiB；更新 CLI、文档和协议测试。这一步只改变 HTTP 契约，容易看清回归来自哪里。
2. **再迁 Eta。** 把管理页和 OAuth 结果页拆成纯数据视图函数 + `.eta` layout/include；保留原有 URL、表单 action、字段名、`data-*` 钩子和展示文案，减少业务测试改动。把对空白敏感的断言升级成 DOM/属性断言，集中做一次转义安全评审。
3. **最后评估 source page 的 Eta 化。** 收益是统一模板和转义；代价是公开 microformats2 结构及字节 ETag 需要重新对齐。先完成前两步已有明确收益，source page 是否跟进按团队对统一性的偏好决定。

推荐现在就按第 1、2 步推进；Fastify 和 Eta 的能力都足够覆盖当前需求，工作量集中到已有测试契约和视图迁移，领域模型可以保持不动。

## 一手来源

外部结论均来自官方文档、版本标签源码，或在上述精确版本的临时安装中实际运行所得。npm 与文档版本核对于 2026-12-21；实施时重新运行 `npm view` 确认稳定版本。

- **Fastify 5.12.10**：[Routes](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Routes.md)、[Hooks](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Hooks.md)、[Lifecycle](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Lifecycle.md)、[Content-Type Parser](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/ContentTypeParser.md)、[Validation and Serialization](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Validation-and-Serialization.md)、[Server](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Server.md)、[Reply](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Reply.md)、[Errors](https://github.com/fastify/fastify/blob/v5.12.10/docs/Reference/Errors.md)、[Testing](https://github.com/fastify/fastify/blob/v5.12.10/docs/Guides/Testing.md)、[v5 migration guide](https://github.com/fastify/fastify/blob/v5.12.10/docs/Guides/Migration-Guide-V5.md)、[defaults source](https://github.com/fastify/fastify/blob/v5.12.10/lib/config-validator.js)、[npm 5.12.10](https://www.npmjs.com/package/fastify/v/5.12.10)。
- **Eta 4.6.1**：[API overview](https://eta.js.org/docs/4.x.x/api/overview)、[configuration](https://eta.js.org/docs/4.x.x/api/configuration)、[template syntax](https://eta.js.org/docs/4.x.x/syntax/template-syntax)、[layouts and blocks](https://eta.js.org/docs/4.x.x/syntax/layouts-and-blocks)、[security](https://eta.js.org/docs/4.x.x/intro/security)、[package.json](https://github.com/bgub/eta/blob/v4.6.1/package.json)、[npm 4.6.1](https://www.npmjs.com/package/eta/v/4.6.1)。
- **官方插件**：[@fastify/cookie v11.1.6 README](https://github.com/fastify/fastify-cookie/blob/v11.1.6/README.md)、[@fastify/formbody v9.0.2 README](https://github.com/fastify/fastify-formbody/blob/v9.0.2/Readme.md)、[@fastify/view v12.0.1 README](https://github.com/fastify/point-of-view/blob/v12.0.1/README.md)、[@fastify/etag v6.2.2 README](https://github.com/fastify/fastify-etag/blob/v6.2.2/README.md)。
- **实测边界**：Fastify 核心与 `@fastify/etag` 的 GET/HEAD/304 差异、Ajv 类型转换、空 JSON 请求体、表单重复键、Cookie 序列化、Eta layout/include/转义和 `inject` 行为均在 Node v24.18.0 的隔离安装中复现；`@fastify/etag` 的 HEAD 异常仅针对上述版本组合，根因未进一步定位。没有做负载、TLS 终止或反向代理实测。
