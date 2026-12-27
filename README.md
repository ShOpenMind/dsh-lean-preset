# dsh-lean-preset

给桌面 profile 用的「精简 Agent preset」bundle：小会话不再为整套工具表付上下文钱。

GitHub：[ShOpenMind/dsh-lean-preset](https://github.com/ShOpenMind/dsh-lean-preset)

当前版本 **0.1.1**，适用于 **DSH 0.4.0-rc.1**（见「兼容性」）。包含 `lean`、`micro` 两个 preset，
以及一个在 preset 作用域上收窄工具表的 `lean-tools` 插件。

## 为什么基线那么大

DSH 每次请求都会带上 **全部可见工具的完整 JSON Schema**。工具表是 profile 级 bundle 注册的全局工具，
preset 自己不能把它们「注销」，只能在 **preset 作用域** 上用 `ctx.tools.restrict()` 把它们遮住
（被遮住的工具连 schema 成本一起消失）。所以本 bundle = 声明两个 preset 的 patch + `lean-tools` 插件。

在 DSH 0.4.0-rc.1 的桌面 profile 副本上实测（`test/e2e.mjs`，工具 schema 字符数为 DSH 自己组装的精确值）：

| 场景 | 工具数 | 工具 schema 字符 | 约 token* | deny 数 |
| --- | ---: | ---: | ---: | ---: |
| Standard / Cordis（默认） | 48 | 43234 | ≈13.6K | 0 |
| Lean 修复前（旧 0.1.0 实现） | 35 | 28378 | ≈9.0K | 0 |
| **Lean 修复后（0.1.1）** | **24** | **19840** | **≈6.3K** | 15 |
| Micro 修复前（旧 0.1.0 实现） | 24 | 18375 | ≈5.8K | 0 |
| **Micro 修复后（0.1.1）** | **9** | **7557** | **≈2.4K** | 19 |

\* token 为按旧 README 同一口径（约 3.17 字符/token）估算，只用于同表对比；精确值随模型 tokenizer 变化。
另有约 2K 的系统提示/ACP 指令不计入上表。旧 README 的「58 工具 / 21.5K token」来自 0.4 之前的 profile
（当时还装了 metaphysics 等），与当前安装不可直接比较。

当前桌面 profile 中真正被 `lean`/`micro` 遮掉的重型全局工具（预设作用域内可继承的 18 个全局工具中）：

- `mind_tree`、`load_workspace_dependencies`
- `session_search`、`session_trace`、`session_event_read`、`session_event_search`、`session_event_trace`
- `search_context`、`acp_cache`、`acp_read_original_image`
- `memory_save`、`memory_recall`、`memory_update`、`memory_forget`（仅 `micro` 遮；`lean` 保留）
- 根层 AgentToolRegistry 的 `team_task_create`/`team_task_get`/`team_task_list`/`team_task_update`
  也在无作用域全集里，因此会被 deny（但 preset 作用域本来就看不到它们，见「工作原理」）

`lean` 另外**不含**（它的插件栈没有挂载这些 provider，因此不存在于 lean 的工具表里）：命理、office、
plugin manager/market、`subagent`/`subagent_fork`/`workflow`、`schedule_*`、`cordis_inspect`、team 工具等。
其中如果某个 profile 把它们中的任何一个注册成**全局工具**，因为不在 `keep` 里，也会被 `lean-tools` 自动 deny。

## 里面有啥

| 文件 | 作用 |
| --- | --- |
| `cordis.patch.yml` | `insert` 两行 `@deepseek-ai/dsh-agent-preset`，声明 `lean`、`micro` 两个 preset 的插件栈，以及各自的 `lean-tools` 配置（`keep` 列表） |
| `lib/index.js` | `lean-tools` 插件：在 preset 作用域读无作用域全局目录，按 `keep` 计算 `deny`，再 `ctx.tools.restrict({ deny })` |
| `package.json` | `dsh.bundle.patch` 指向 patch；`engines.dsh`、`test` 脚本 |
| `test/e2e.mjs` | 针对当前安装的真实端到端测试（复制当前 desktop profile 副本、进程内启动、检查真实 preset 作用域） |
| `test/legacy-index-0.1.0.js` | 旧 0.1.0 插件实现的只读 fixture，仅供 `--baseline` 对比；不会替换工作区文件 |

### Lean 保留哪些工具（实测 24 个）

- 自己的 17 个：`ask_user_question`、`pwsh`、`job_kill`/`job_list`/`job_output`、
  `create_goal`/`get_goal`/`update_goal`、`todo_write`、`read`/`write`/`edit`/`read_image`、`glob`/`grep`、
  `skill`、`present`（compaction 自动压缩 + `/compact` + tool-result 剪枝也在这份插件栈里）
- 7 个保留的全局工具：`acp_status`、`compress`、`decompress`、`memory_save`/`memory_recall`/`memory_update`/`memory_forget`
- 另有 `web_search`/`web_fetch`：由 `dsh-tool-web` 经 AgentToolRegistry 注册的 **agent 级** 工具，
  只在具体 agent 的 web 路由就绪时出现，不在 preset 作用域的 `tools.getAll()` 里；它们保留在 `keep` 中，
  且不会进入 deny 列表，所以不会被遮罩影响（见「限制与验证边界」）。

### Micro 保留哪些工具（实测 9 个）

- 自己的 6 个：`read`/`write`/`edit`/`read_image`、`glob`/`grep`
- 3 个保留的全局工具：`acp_status`、`compress`、`decompress`
- 另有 agent 级的 `web_search`/`web_fetch`（同上，不在 preset 作用域测量内）
- 没有 shell、jobs、todo、goal、skill、present、ask、委派、计划、office；web 输出也收紧
  （`searchMaxResults: 3`、`searchMaxQueries` 等见 patch），tool-result 剪枝阈值 2000/1100/400 字符。

它存在的直接原因：小窗口模型（如 9B）的工具表固定开销过大；`micro` 把工具 schema 压到约 2.4K token，
给小窗口留出对话空间。`lean` 面向 18K 以上窗口的模型。

## 兼容性（DSH 0.4.0-rc.1）

**旧实现为什么静默失效。** 0.1.0 用 `ctx.tools.view(undefined)?.restrictableNames` 取全局工具名来算 deny。
DSH 0.4.0-rc.1 的 `ToolsService` 已没有 `view()` / `restrictableNames`（安装包内 0 命中），
可选链把 `undefined` 吞掉 → `sweep` 得到空名单 → 不报错、不 deny，lean 会话恢复成未裁剪的 35 个工具。

**0.1.1 的做法。** 只用 0.4 的公开 API：

- `ctx.tools.getAll()`：**不带 scope 参数**调用时返回根视图（全局层 + 根层 include 的注册表，例如
  `team_task_*`）。在 preset 作用域插件里调用也一样：`getAll(undefined)` 走 `selectBaseRoot(undefined)`，
  只看 unscoped root，不会把 preset 自己的工具算进去。
- `ctx.tools.restrict({ deny })`：在 preset 作用域调用（Cordis 把 `this.ctx` 绑定为调用方上下文；
  unscoped 上下文调用会直接抛错，这是设计约束）。`deny` 接受任意名字（除保留名 `run_code` 外不校验），
  所以可以对晚注册的全局工具先写进 deny 名单；`allow` 则要求名字必须在可继承工具集里，且会误伤
  preset 自有工具，因此**只用 deny**。
- `tools/change` 事件：全局注册表变化时重新计算并补 deny；`restrict()` 自身会同步触发表单事件，
  所以监听器只做防抖调度，不在回调里重入 sweep。

**0.4 的 restrict 语义（已核对源码并在真实安装上验证）。** `restrict` 限制的是作用域**继承**的工具：

- preset scope 自己的注册（`read`、`write`、`pwsh` 等）在该作用域豁免，不受本层 deny 影响；
- preset scope 是每个 agent scope 的父作用域，agent 及其子代理会继承这份限制（`inheritance` 用例用
  createScope 模拟了子作用域）；
- 被 deny 的只有「不在 `keep` 里的无作用域全局工具」，因此 preset 自有工具、preset 内注册的
  `web_search`/`web_fetch` 等 agent 级工具都不会被 deny 命中；
- 其他 preset（Standard/Cordis）不继承 lean/micro 的限制，工具表保持 48 个、deny=0。

**版本范围。** `engines.dsh: ^0.4.0-rc.1`、`node: >=22`。0.4.0-rc.1 的测试环境是 Electron 自带 Node
（node 24.22.3 / electron 44.11.5）。0.3 的 `view()` API 不再受支持；若未来 0.4.x 再改 API，
插件会按「只 warn、不抛异常」降级（每个不同错误只 warn 一次并继续重试），会话照常打开但工具表不会变瘦。

## 自动压缩：小窗口必须按模型单独配

`compaction-basic` 的默认策略是给大模型写的：`headroomTokens` 默认 **65536**
（`dsh-compaction-basic/lib/index.js:63`），触发点是

```
thresholdTokens = floor(min(窗口 × thresholdRatio, 窗口 − 输出预留 − headroomTokens))
```

窗口 28672、输出预留 8192 时 `28672 − 8192 − 65536 < 0`，它会在第一次用到该模型时抛
`TargetPressureConfigError`（只 warn 一次），也就是说 **自动压缩根本不执行**，历史只增不减。

所以 `lean` 与 `micro` 都给 9B 这条路由单独配了策略（`modelPolicies` 按 provider/model 精确匹配，
不影响 35B 和 DeepSeek）：

```yaml
# lean：只覆盖 9B 这条路由，其它模型仍走默认
- id: compaction-basic
  config:
    modelPolicies:
      - provider: freetoken-qwen
        model: Download
        thresholdRatio: 0.7     # min(28672 × 0.7, 20480 − 4096) = 16384
        headroomTokens: 4096
        retainTokens: 4096      # 折叠后原文保留 4K
        maxTokens: 2048         # 单次摘要上限

# micro：它本来就是给 28672 窗口的，直接写在顶层
- id: compaction-basic
  config:
    thresholdRatio: 0.7
    headroomTokens: 4096
    retainTokens: 4096
    maxTokens: 2048
```

`maxTokens` 不能太小：实测 512 时 9B 的摘要会被截断（`compaction/end` 报
`summarization truncated at the token cap (incomplete checkpoint)`），改成 2048 后摘要正常产出
（`compaction/summary` 有完整分节文本），折叠成功后 `compaction/end` 无 error。

## 工作原理（`lib/index.js`，0.1.1）

1. mount 时按 `config.keep`（缺省为内置 29 名 `DEFAULT_KEEP`）建 keep 集合；`sweep()` 读
   `ctx.tools.getAll()` 的无作用域全局工具名。
2. `pending = known.filter(name => name !== 'run_code' && !keep.has(name) && !denied.has(name))`；
   若不为空，调用一次 `ctx.tools.restrict({ deny: pending })`，保存 disposer 并把名字计入 `denied`。
   之后哪怕全局表新增同名/新工具，也只会对新增部分再补一次 deny（多次 restrict 叠加，互不覆盖）。
3. `tools/change` 触发后经 50ms 防抖再 sweep（`restrict` 同步 emit 时只记 `rerun`，绝不重入）；
   mount 后前 8 秒每 100ms 有一次 burst poll，另有 2 秒一次、持续 60 秒的兜底 poll，覆盖注册顺序/慢初始化。
   实测晚注册的全局工具 `e2e_late_global` 在 **约 110ms** 内被遮住。
4. 任何一步抛错：通过 `ctx.logger.warn` 打一条 `lean-tools: tool mask not applied: ...`（同一错误只打一次），
   下一个周期重试；不会让 preset 挂载失败，也不会静默。成功一次后清空告警去重状态。
5. dispose 时停掉计时器、解绑事件、倒序调用所有 restrict disposer（撤销本插件的遮罩）。

## 装 / 卸

装（推荐用插件管理器，桌面 app 会热生效，不用重启）。从 GitHub Release 装：

```
plugin_manager install_bundle target="https://github.com/ShOpenMind/dsh-lean-preset/releases/latest/download/dsh-lean-preset.tgz"
```

或者从本地源码装（开发时）：

```
plugin_manager install_bundle target="link:C:/path/to/dsh-lean-preset"
```

或者 CLI（非 desktop 的 profile 才不会被拒）：

```
dsh plugin --profile <profile> add C:/path/to/dsh-lean-preset
```

卸：`plugin_manager remove_bundle target="dsh-lean-preset"`。

**改完代码后的重载。** 本 bundle 只通过 `dsh-agent-preset-registry` 的 PresetTree 挂载，
不在宿主 `ctx.loader.entries()` 里；对运行中的 GUI 改 `lib/index.js` 后 HMR 会报
`restart-required / unmanaged-plugin`，不会自动热替换。只把 bundle `enabled=false` → `enabled=true`
弹跳也不够：profile 里指向工作区的 junction 仍把该目录映射在 profile 中，旧模块不会被驱逐。
已验证可行的做法是 `plugin_manager remove_bundle target="dsh-lean-preset"` 后再用
`install_bundle` 装回（指向同一路径或新包），或直接重启 DSH；已有会话的 preset revision 不会变。

## 用

新建会话时在预设选择里挑 **Lean**（18K 以上的窗口）或 **Micro**（9B 这类 18K 窗口的本地小模型）；
想每次默认用它，在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 末尾加：

```yaml
- id: agent-preset-registry
  config:
    default: lean
```

要回重型能力（命理、脑图、团队、子代理、workflow、插件管理）就在新会话选 **Standard** / **Cordis** ——
preset 是**按会话**生效的，已有会话的 preset revision 也不会变。

## 改 keep 列表

不用改代码：在 preset 行里给插件传 `config.keep`（数组）即可，名字是**全局**工具名
（`tools.getAll()` 无作用域返回的名字）。不在 `keep` 里的全局工具会被 deny 掉。

```yaml
- id: lean-tools
  name: dsh-lean-preset
  config:
    keep:
      - acp_status
      - compress
      - decompress
      - memory_save
      - memory_recall
      - memory_update
      - memory_forget
      - metaphysics_chart   # 想留命理就加回来（若它是全局工具），代价是它的 schema
```

说明：

- `deny` 接受不存在的名字，所以保留旧名称或提前写入暂时没装的名字都无害；`keep` 里的名字如果当前不是
  全局工具，只是不产生效果。
- preset **自己**注册的工具（`read`、`pwsh` 等）不需要写进 `keep`（它们不在无作用域目录里，不会被 deny）；
  旧版 `DEFAULT_KEEP` 仍保留这些常见名字，是为了兼容「同名工具被注册为全局」的情况。`lean`/`micro` 的
  patch 自己的 `keep` 列表则保持 7 / 11 项不变（其中 `web_search`、`web_fetch` 是 agent 级名称，保留它们
  是为了明确表达意图）。
- `run_code` 是保留名，`restrict()` 不允许 deny，插件会跳过它；`lean`/`micro` 不挂 PTC 根，正常不会出现。

## 测试（`test/e2e.mjs`）

在真实安装上验证，而不是 mock：

```
cd /path/to/dsh-lean-preset

# 1) 旧 0.1.0 实现复现失效：应当 FAIL（exit 1），报告在 test/reports/e2e-baseline-report.json
node test/e2e.mjs --baseline

# 2) 当前 0.1.1 实现：应当 PASS（exit 0），报告在 test/reports/e2e-report.json
node test/e2e.mjs
# 或者：npm test / pnpm test
```

环境变量（一般不用改）：`DSH_E2E_PROFILE`（默认 `~/.dsh/profiles/desktop`）、`DSH_E2E_HOME`、
`DSH_E2E_ASAR`（默认 `file:///D:/DeepseekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/`）、
`DSH_E2E_EXE`（默认 `D:\DeepseekHarness\DeepSeek Harness.exe`）。用系统 Node 24+ 直接运行时会自动
re-exec 到安装的 Electron-as-node（`process.versions.electron` 判定，环境里是否已有
`ELECTRON_RUN_AS_NODE` 不影响）；也可以手动：

```
$env:ELECTRON_RUN_AS_NODE='1'; & 'D:\DeepseekHarness\DeepSeek Harness.exe' test/e2e.mjs
```

脚本做什么：

- 把当前 desktop profile 的 `package.json`、`cordis.patch.yml`、`node_modules` **复制成真实文件/目录**到
  `test/.tmp/profile`（junction 被解引用为真实副本，`.git` 等跳过；实测 62 个 node_modules 条目、约 79MB、
  0 links、约 11 秒）。**绝不创建 junction，也绝不碰真实 profile 或工作区 bundle 的源码**；
  `DSH_HOME` 重定向到 `test/.tmp/home`，进程内启动副本时绑定 `--port 0 --no-open`，不会动正在运行的 GUI。
- `--baseline` 只在**副本**里把 `lib/index.js` 换成 `test/legacy-index-0.1.0.js`（并核对字节一致），
  工作区文件不变；报告记录 `profile.baselineApplied`、`profile.copiedLeanVersion`。
- 启动后用真实 `agentPresets.acquireScope(id)` 拿到 preset 作用域，比较 `tools.getAll(scope)`、
  `systemPrompt.assemble({ scope }).tools`、`tools` 内部层（restrictions / ownTools）、
  模拟子 agent 作用域 `dshScope.createScope(ctx, key, { parent: presetKey })` 的继承结果；
  在 boot 后注册一个迟到全局工具，验证 `tools/change` 路径的遮罩延迟。
- 报告落盘在 `test/reports/`（跨运行保留）；`test/.tmp`（约 80MB 的一次性 profile 副本）可随时删除，
  脚本下次运行会重建。清理代码用 `safeRemoveTree()`：不跟随链接、只删除 `test/.tmp` 下的路径、
  从不对含 junction 的树调用 `fs.rmSync`。
- 共 **59** 项断言：keep 列表与 patch 一致、副本 link-free、加载的 bundle 层/实现来源正确、
  `ToolsService` 公开 API 存在、lean/micro 的 deny 并集 = 全局全集 − keep、所有非 kept 继承全局被隐藏、
  heavy 全隐藏、preset 自有工具存活、可见集恰为 kept+own、遮罩确实比未遮罩的 standard 小、
  晚到工具在 1.5s 内被遮（实测 ~110ms）、standard/cordis 完全不受影响、子作用域继承等。

**实测对比（2026-12-27，DSH 0.4.0-rc.1，Electron-as-node）：**

| 指标 | `--baseline`（旧 0.1.0 实现） | `node test/e2e.mjs`（0.1.1） |
| --- | --- | --- |
| 结果 | **FAIL**，exit 1 | **PASS**，exit 0 |
| 断言 | 41/59 通过，18 失败，errors=0 | **59/59 通过**，errors=0 |
| lean | 35 工具 / 28378 字符 / deny 0 | **24 工具 / 19840 字符 / deny 15** |
| micro | 24 工具 / 18375 字符 / deny 0 | **9 工具 / 7557 字符 / deny 19** |
| standard / cordis | 48 / 48 工具，43234 字符，deny 0 | 48 / 48 工具，43234 字符，deny 0 |
| 晚到全局工具 | 未被遮（settleMs=-1） | 被遮（settleMs≈110ms） |
| lean 子作用域 / standard 子作用域 | 35 / 48 工具 | 24 / 48 工具 |

**已知限制与验证边界：**

- 测试是**进程内**启动一次性 profile 副本，不是启动第二个桌面 GUI，也不发真实模型请求；验证到
  「真实 DSH 0.4.0-rc.1 运行时 + 真实 preset 注册表 + 真实工具作用域 + 真实 systemPrompt 组装」这一层。
- `web_search`/`web_fetch` 是 agent 级工具（`dsh-tool-web` 通过 AgentToolRegistry 注册，只在具体 agent 的
  web 路由就绪时出现），e2e 不创建带 web 路由的真实 agent，所以**不直接断言它们在会话里可见**；
  只验证它们不出现在无作用域 deny 名单里、保留在 keep 中，且 `restrict` 不会影响 agent 级/自有注册。
  修复后在真实 Lean 会话里是否可见，需要在 bundle 重载后用带 web 路由的会话确认。
- 副本里 stderr 会出现两条与本插件无关的启动告警：`desktop-product-telemetry` 的
  `$.serviceVersion missing required value`（`dsh: warning: 2 entries did not activate`）与随之 pending 的
  `product-analytics`，因为副本的 profile 配置没有桌面 telemetry 字段；报告 `errors=0`，不影响
  tools/agentPresets 服务，也不计入断言失败。真实桌面 profile（有 telemetry 配置）不会出现这两条。
- 没有测试「运行中的 GUI 热重载」：HMR 对 PresetTree 挂载的 bundle 不会自动替换，需要按上面
  「装 / 卸」里的 bundle 弹跳或重启，之后以真实会话抽查为准。

## 注意

- 遮罩注册在 **preset scope** 上，preset scope 是每个 agent scope 的父 scope，所以选了这个 preset 的会话
  都生效；没有选它的会话（Standard/Cordis 等）完全不受影响。
- 必须用 `deny` 而不是 `allow`：`allow` 会按「可继承工具名」校验并作用于继承工具，preset 自有工具对
  子作用域是继承层，用 `allow` 会把它们一起挡掉；`deny` 只列出「无作用域全局目录里不在 keep 的名字」，
  因此 preset 自有工具和 agent 级工具不会被误伤。
- 遮罩只影响**继承**工具。preset 自己的 scoped 工具在预设作用域一直可见；它们作为子作用域的继承工具时，
  因为名字不在 deny 名单中（不在无作用域目录里），所以也不受影响。唯一要注意的是：如果某个自有工具
  同时被别的插件注册成了**全局**工具，请把该名字加入 `keep`（`DEFAULT_KEEP` 已包含常见的那些）。
- 如果 `ctx.tools.getAll()` / `ctx.tools.restrict()` 抛错（未来版本 API 变化等），插件只打 warn（同错一次）、
  继续重试，不抛异常，会话照常能开，只是工具表没变瘦——不会再像 0.1.0 那样「静默无告警」地失效。
