# dsh-llm-deveco

在 DeepSeek Harness 里使用华为 **DevEco Code** 的免费模型 —— 渠道当前提供 `DeepSeek-V4.1-Flash-1017`，走你自己的华为账号，不用到处复制 API Key。

插件做两件事：

1. **托管 DevEco OAuth 代理。** `proxy/` 是一个只监听环回地址的小型 HTTP 代理，对外提供 OpenAI Chat Completions（以及可选的 Anthropic Messages）接口，用华为账号令牌给请求签名，并自行续期。默认监听 `127.0.0.1:17128`。
2. **注册 `deveco-code` provider。** 指向该代理，并让模型列表跟随代理实际公布的内容自动更新。

全程在本机：代理只监听环回地址，除了 DevEco 自己的 API 之外不向任何地方发流量。

## DSH 版本兼容

`engines.dsh` 声明本 bundle 支持的宿主版本：`>=0.1.7-rc.1 <0.5.0-0`。已针对 **DSH `0.4.0-alpha.1`** 验证（`@deepseek-ai/dsh-llm` / `dsh-llm-pi-ai` 均为 `0.4.0-alpha.1`，pi-ai `1.11.0`）：`PiAiAdapter` 仍然读取 `profiles()`、`auth` 与 `resolveApiKey(provider, profile)`，provider 仍然通过未变化的 `ctx.llm.registerAdapter()` / `ctx.llm.registerConfigurableProviders()` 注册。0.4.0 的破坏性变更（agent carrier、辅助模型设置、`ctx.on()` 选项、jobs、workspace、schedule、pi-ai 目录数据）都不触及本插件的 provider 路由。

## 安装

1. 把这个仓库作为 DSH bundle 安装 —— 在 DSH Desktop 打开 *插件 → 添加插件*，或在终端执行：

   ```bash
   dsh plugin --profile <profile> add https://github.com/ocren0/dsh-llm-deveco
   ```

   （`<profile>` 是 DSH 实际使用的 profile，例如 `desktop`。）
2. 重启 DSH，让宿主加载插件。
3. 登录一次，见下节。

bundle 会插入一个 Loader 项：

```yaml
- insert:
    - id: dsh-llm-deveco
      name: dsh-llm-deveco
```

## 登录

在任意浏览器打开 **http://127.0.0.1:17128/v2/login**，走完华为账号流程。令牌由代理自己保存并在过期前续期，所以只需登录一次；`http://127.0.0.1:17128/v2/status` 可查看会话状态（`logged_in`、`user`、`expires_in_ms`）。

自检代理是否可用：

```bash
curl http://127.0.0.1:17128/v2/models
curl http://127.0.0.1:17128/v2/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"DeepSeek-V4.1-Flash-1017","messages":[{"role":"user","content":"hi"}]}'
```

然后在模型选择器里选 **DevEco Code**。

## 配置

所有键都可省略，默认值就是普通机器上该用的值。

```yaml
- id: dsh-llm-deveco
  config:
    port: 17128          # 首选代理端口
    extraPorts: 2        # 被占用时再试 17129、17130
    reuseExisting: true  # 端口上已有健康代理则复用；别人启动的代理我们绝不关闭
    displayName: DevEco Code
    modelIds: []         # 只显示这些模型 id；留空 = 代理列出的全部
    refreshMinutes: 10   # 每隔多久重读 /v2/models；0 表示不刷新
```

几个关键行为：

- **端口已被占用。** 如果端口上已经有健康的 DevEco 代理（例如你同时手动跑着代理），插件直接复用，并在关闭时保持原样；如果端口被别的东西占着，就按 `extraPorts` 往上找第一个空闲端口，自己启动代理。
- **模型目录。** 启动时从代理读取，之后每 `refreshMinutes` 重读一次。未登录的代理会用编译期写死的静态清单回答 `/v2/models`（而不是渠道真实目录），所以没有账号登录时插件显示自己的内置目录（`DeepSeek-V4.1-Flash-1017`），只有 `/v2/status` 报告 `logged_in: true` 之后才以代理为准。代理完全连不上时保留现有目录并记一条 warning，而不是把模型选择器清空。
- **DSH 侧不存凭据。** provider 只给代理一个固定的占位 key，真正的令牌始终留在代理自己的存储里。

## 令牌位置

代理把会话保存在 `<opencode 配置目录>/deveco-oauth/jwt.json`（0600 权限的 JSON 文件）。该目录依次取 `$OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode`、`~/.config/opencode`，所以在 Windows 上是 `%USERPROFILE%\.config\opencode\deveco-oauth\jwt.json`。删掉该文件即退出登录；`/v2/logout` 是更礼貌的做法。

## 说明

- 这是**非官方**集成。它用的是 DevEco Code 助手自己用的接口，走你自己的账号和它的免费额度。限流和配额取决于华为的策略，用于大量自动化时请自行评估风险。
- 代理来自 [`@wanghui-code/deveco-oauth`](https://www.npmjs.com/package/@wanghui-code/deveco-oauth)（MIT）；`index.js` 是 DSH 这一侧，负责托管代理并注册 provider。
- 插件的模型描述符一律声明为纯文本、不支持 reasoning effort，与上游模型自身的能力无关；工具调用回传仍按代理的规范化逻辑透传。

## 导入 DevEco 会话

DevEco Code 把对话存在 `~/.local/share/deveco/deveco-stable.db`（opencode 风格的 SQLite：`session` / `message` / `part`），DSH 存的是 `~/.dsh/sessions/<workspace-key>/session-<uuid>/session.v4.jsonl.zstd` 事件日志。`tools/import-deveco-sessions.mjs` 把前者转成后者：一个 DevEco 会话对应一个 DSH 会话，一条用户消息对应一个 turn，一条 DevEco 助手消息（一次 step）对应一个 DSH step。

```bash
node tools/import-deveco-sessions.mjs --list        # 看看有哪些会话、哪些已导入
node tools/import-deveco-sessions.mjs --dry-run     # 只打印将要写出的文件
node tools/import-deveco-sessions.mjs               # 导入全部（默认）
node tools/import-deveco-sessions.mjs --session ses_xxx   # 只导一个，可重复
node tools/import-deveco-sessions.mjs --force       # 重新导入并覆盖同一个 DSH 会话
node tools/import-deveco-sessions.mjs --force --keep-reasoning --tool-output-chars 100000   # 满保真度重写
```

几个约定：

- **需要 Node ≥ 22.5**（脚本用内置的 `node:sqlite` 只读打开 DevEco 的库，不装任何依赖）；DevEco 侧的数据库不会被写。
- **工具调用扁平化成文本。** DevEco 的 tool part 没有 DSH 的回放状态，所以每个调用渲染成 `🔧 **工具名** — 说明` 加命令/输出的代码块（`--tool-output-chars` 控制截断，默认 1200）；reasoning part 默认丢弃（没有 replayState，`--keep-reasoning` 可保留为文本块），patch part 记成一行文件清单。
- **可反复运行。** `~/.dsh/deveco-session-import.json` 记录 DevEco 会话 id 到 DSH 会话 id 的映射：内容没变的跳过；DevEco 那边又聊了几轮，就只把新增的 turn **追加**进已有的 DSH 会话（seq 接着写，历史不动）；`--force` 才用同一个 DSH 会话 id 整份重写。所以导入后继续在 DevEco 里用同一个会话也没关系，再跑一次就能补全——但重写前要先在 DSH 里关掉那个会话，否则内存里的旧状态会和文件对不上。
- **满保真度要显式开启。** 默认为了可读性会截断：超过 1200 字的工具输出被裁掉，reasoning 直接丢弃。想把已有会话补成完整转录，就用 `--force --keep-reasoning --tool-output-chars 100000`（设成比最长输出还大即可，效果相同）；patch 的文件清单始终只保留简短预览。
- **标题带 `(DevEco)` 后缀**，方便和 DSH 原生会话区分。
- 导入的会话声明的是 `deveco-code` provider 的模型名，所以接着用 DevEco Code 继续聊时上下文是连贯的。

### 校验导入结果

`tools/verify-deveco-import.mjs` 用 `deveco export <sessionID>`（DevEco 自带的 JSON 导出）作为独立参照，逐条检查每个助手消息的 text、reasoning、工具输出是否**逐字**出现在导入后的 DSH 日志里：

```bash
node tools/verify-deveco-import.mjs                        # 校验 manifest 里的全部会话
node tools/verify-deveco-import.mjs --session ses_xxx      # 只校验一个
```

有任何丢失就以非零退出码结束，所以改完导入器可以直接拿它回归。

## 开发

- `index.js` —— provider 注册、代理生命周期和 `Config` schema。
- `lib/catalog.js` —— 不依赖宿主的纯函数：模型目录解析、端口候选顺序、模型描述符与 single-flight 刷新。
- `test/catalog.test.mjs` —— 这些纯函数的 `node:test` 测试。
- `proxy/` —— 内嵌的 DevEco OAuth 代理（`@wanghui-code/deveco-oauth`，MIT）；自带的 `package.json` 与已构建的 `dist/` 自包含。

用普通 Node（>= 20.11，无需安装依赖）即可跑测试：

```bash
npm test
```

## 许可证

MIT
