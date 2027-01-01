# dsh-vault

中文 | [English](README.en.md)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）
插件，把**所有对话和日志保存在工作区文件夹内部**，让工作区文件夹成为自包含、
可移植的存档。

安装 `dsh-vault` 后，每个工作区文件夹里会出现一个 `dsh-session-vault/` 目录：

```
my-project/
  dsh-session-vault/
    workspace.json          # 工作区名称（标题）+ 保险库标记
    sessions/
      <session-id>.jsonl    # 每个会话一个追加式对话日志
```

- 每个 `cwd` 指向该工作区主目录（DSH 0.4 起是工作区默认环境的主目录）的
  会话都会在发生时被实时镜像到 `dsh-session-vault/sessions/`。
- 工作区标题被缓存在 `dsh-session-vault/workspace.json` 里。

## 为什么这样就能在新电脑上恢复

1. 把工作区文件夹（整个目录，包括 `dsh-session-vault/`）复制到新电脑。
2. 在新电脑上安装 DSH 和本插件。
3. 把复制的文件夹作为工作区打开。

打开时，`dsh-vault` 会把保险库里的每个会话导入回 DSH 持久化（并把每个会话的
`cwd` 重新绑定到文件夹当前所在位置），同时从 `workspace.json` 恢复工作区名称。
所有对话——包括工作区名称——都会回来。

## 安装

### DeepSeek Harness 桌面版

在桌面版的**插件管理**里添加插件时，填 GitHub 规格（注意不是包名），并且**必须
在 `#` 后带上完整的 40 位 commit sha**：

```
github:XiaoWind/dsh-vault#8e5ff2b91dd56a2e09c8e899fead5382e4ae7dd7
```

这个哈希是真实值（写本说明时 `main` 的最新提交，版本 0.4.1），不是占位符。

**为什么要填：自动更新依赖它。** DSH 的插件管理器只能自动替换“固定在完整 commit
上”的 Git 安装；省掉 `#<sha>` 的 `github:XiaoWind/dsh-vault` 装的是浮动的最新
提交，没有可供替换的固定来源，升级时只能先移除再重装。7 位短 sha 同样不够，必须
是完整 40 位。

sha 不要自己编，用下面任一种方式取（三种都得到同一形状的 40 位十六进制）：

```sh
# 1) 直接问远端 main 的最新提交（不需要克隆；Linux / macOS / Git Bash）
git ls-remote https://github.com/XiaoWind/dsh-vault.git refs/heads/main

# 2) Windows PowerShell
(Invoke-RestMethod https://api.github.com/repos/XiaoWind/dsh-vault/commits/main).sha

# 3) 本地已克隆的仓库
git rev-parse HEAD
```

也可以打开 GitHub 仓库的 **Commits 页面**，点开某次提交后复制它的完整 sha（提交
标题右侧的复制按钮）。想复现某个旧版本时，同样取那次提交的完整 sha 填在 `#` 后。

桌面版会在 profile 目录里执行 `pnpm add`，并用本包 `engines.dsh`
（`>=0.4.0-rc.2 <0.5.0`）校验当前 DSH 版本；不兼容时拒绝安装并回滚
`package.json`、`pnpm-lock.yaml` 和 `node_modules`。校验通过后把本包加入
`dsh.profile.bundles`。**安装后按提示重启桌面应用**才会生效。

> **必须使用 `github:owner/repo` 这种规格。** 本插件没有发布到 npm registry，
> 只写 `dsh-vault` 会去 npm 上查找，安装会失败。

### CLI / Web 版

```sh
# 先按上一节任一种方法取得当前 main 的完整 40 位 sha，再安装
dsh plugin --profile web add "github:XiaoWind/dsh-vault#<40 位 commit sha>"
```

 这里同样**必须带完整 40 位 sha**：不带 sha 只会装到当时的最新提交，之后无法被
 自动更新（见下文「自动更新」与「更新插件」）。

`dsh plugin` 会把参数转发给 `web` profile 目录内的 `pnpm`，随后自动把该包加入
`dsh.profile.bundles` 层级列表（因为本包声明了 `dsh.bundle.patch`）。安装后请
重启 Web 应用。

> 本插件注入 `sessionPersistence`、`workspaceRegistry` 和 `commands` 服务，因此
> 只在包含这些 host 服务的 profile 中生效——官方自带的 `web` profile 就包含它们。

## 自动更新

插件启动约 90 秒后、以及之后每 6 小时，会查询 GitHub 上 `XiaoWind/dsh-vault` 的
最新 commit：

1. 读取该 commit 的 `package.json`，仅当 `version` 比**已安装**的版本新时才动作；
   比较用的是插件管理器报告的磁盘版本，因此新版本装上但尚未生效时不会重复安装；
2. 若新版本声明的 `engines.dsh` 不接受当前运行时，只在会话里发一条通知，写明
   “先升级 DeepSeek Harness”——**绝不安装一个当前运行时加载不了的版本**；
3. 若兼容，则调用 DSH 插件管理器的 `updateBundle`，用
   `github:XiaoWind/dsh-vault#<新 sha>` 替换现有依赖；兼容校验与失败回滚都由插件
   管理器负责，装好后需要重启才生效时会明确提示重启；
4. 安装失败、或 GitHub 查询失败，都会在会话里留一条通知，并在 15 分钟后重试。

插件自己是被热更（HMR）换掉的实例时，发起安装会先退出 HMR 的事务上下文——
否则插件管理器会以 “HMR transactions cannot be nested” 拒绝，热更后的实例就再也
装不了下一个版本。宿主不提供该逃逸口时，通知会直接让你重启一次应用。

**为什么必须由插件自己装**：本插件只发布在 GitHub，没有 npm 包。DSH 插件页的
「更新」动作只对带安装目标的 bundle 出现，Git 来源的 bundle 永远没有——在设置里
手动点是点不出更新的。而 Git 安装固定到完整 commit 后，插件管理器可以用新的固定
规格替换它；浮动安装（当初没带 `#<sha>`）没有可替换的固定来源，会先提示一次性重装。

更新只替换插件代码，**不会改动任何保险库文件**；检查前后 `dsh-session-vault/`
里的记录保持原样。

检查失败（网络、HTTP、或读不到 `package.json`）时 15 分钟后重试。查询走
`api.github.com`（contents API），失败时回退 `raw.githubusercontent.com` 与
`cdn.jsdelivr.net`；未认证请求被限流时可设置 `GITHUB_TOKEN`。

可在 profile 的 `cordis.patch.yml` 中调整：

```yaml
- id: vault
  config:
    updateCheck: false               # false 关闭检查与自动更新
    updateCheckIntervalMs: 21600000  # 两次检查间隔（默认 6 小时）
    updateInitialDelayMs: 90000      # 启动后首次检查延迟（默认 90 秒）
```

设置环境变量 `DSH_PLUGIN_AUTO_UPDATE=0` 可全局关闭。立即检查并按同样的规则更新：
`/vault update`。

## 更新插件（手动）

自动更新被关闭或失败时才需要手动升级。

**桌面版**：在插件管理里移除本插件，再按「安装」一节用**新的完整 40 位 sha** 重新
添加 `github:XiaoWind/dsh-vault#<新 sha>`；更新后重启桌面应用。

**CLI / Web 版**：

```sh
# 已固定 sha 的安装：重新 add 新的完整 40 位 sha 即完成升级
dsh plugin --profile web add "github:XiaoWind/dsh-vault#<新的 40 位 sha>"

# 浮动安装（当初没带 #<sha>）没有可替换的固定来源：先移除，再按「安装」一节重装
dsh plugin --profile web remove dsh-vault
```

更新后请重启应用——bundle 层在启动时组合，运行中的进程不会热更已安装的插件。

## 用法

保险库全自动运行，无需额外配置。提供了 `/vault` 斜杠命令用于查看和手动控制：

| 命令 | 作用 |
|---|---|
| `/vault status` | 查看已保险的工作区及每个工作区的会话数量。 |
| `/vault restore` | 立即为已知工作区导入保险库中的会话/标题。 |
| `/vault export` | 立即把当前持久化数据（重新）写入保险库文件。 |
| `/vault update` | 立即检查并在兼容时安装新版本（与自动更新同一套规则）。 |
| `/vault help` | 查看帮助。 |

### 行为说明

- **持续镜像。** 会话每追加事件，就按顺序写入该工作区的
  `dsh-session-vault/sessions/<id>.jsonl`；会话销毁时会把文件重写为一份干净快照。
- **按当前会话格式原样保存头部。** 保险库文件头部的字段集完全跟随宿主会话格式
  （v4 要求 `isSeeded`，并拒绝早已废弃的 `seedLength`），因此插件不会因为宿主
  格式演进丢字段或伪造字段。
- **自动恢复。** 启动时、以及每次打开工作区时，插件都会导入 DSH 持久化中缺失
  的保险库会话，并应用保险库里的标题。在全新电脑上把复制的文件夹作为工作区打开，
  同样会触发恢复。
- **路径可移植。** 导入时会把会话的 `cwd` 重新绑定到工作区当前的绝对路径，因此
  复制到不同位置的文件夹也能干净恢复。
- **幂等。** 已存在于持久化中的会话不会被重复导入；无需变更时，挂载/重命名不会
  产生任何写入。
- **恢复出来的会话不会留在归档里。** 归档是"注册表全局"的：会话会从所有列表里消失，
  但保留工作区里的位置。插件在**导入**会话时会把它从归档集合取出；显式执行
  `/vault restore` 时，也会把该工作区保险库里已存在的会话一并取出——否则"恢复成功"
  和"什么都没发生"在界面上完全一样。启动流程只处理它自己导入的会话，**不会撤销用户
  主动做的归档**。
- **记录会自动补全。** 插件只在自己运行期间镜像事件；如果某个会话在插件未加载时
  （切换运行时、重装插件等）继续追加事件，这一段就不会进入保险库文件。会话再次
  打开时，插件会比对文件与内存中的完整日志并补全文件；会话销毁时也会写入完整
  快照。`/vault export` 则按当前持久化数据强制重写全部保险库文件，可随时彻底修复。
- **记录只会被补全，绝不会被缩小。** 插件只在能读到会话完整日志时才重写记录；读不到
  日志时只补建缺失的头部，绝不拿一份"空日志"覆盖已有记录。任何重写——**包括
  `/vault export`**——都先确认新日志覆盖了记录里**最高**的 `seq`，而不是只看文件最后
  一行：日志末尾可能残留旧世代或同步合并产生的行，只按末行判断会误判记录长短
  （0.1.8 曾因此在 2026-11-19 把一条 1587 条事件的记录覆盖成 52 条）。需要判断"是否会
  缩小"且文件比待写内容更大时，插件会完整扫描求出真实最大 `seq`，超出新日志范围就
  拒绝写入并记警告。确实要用较短的持久化日志覆盖记录时，先手动删除该
  `<id>.jsonl`，再执行 `/vault export` 重建。
- **空壳记录自动修复。** 若保险库记录只剩头部、而 DSH 持久化里该会话仍有内容
  （按存储产物大小判断），启动导出流程会从持久化重新写回整份记录。被误清空的记录
  在重启后会自动恢复，不需要手动操作。
- **不完整的记录按"能还原多少就还原多少"处理。** DSH 的持久化日志必须是 `seq` 从 0
  开始、逐条连续的序列。
  - **缺少开头**（记录从 `seq 6` 开始）：开头的事件已无来源，把后面的事件当成 0 号会
    篡改历史，因此整条记录会被跳过，并在日志里写明原因（`its log starts at seq 6`）。
  - **中间有缺口、开头完整**：插件会导入缺口之前那段连续的**前缀**，让会话结束在缺口
    处——崩溃的会话本来就是这个形态——同时记一条警告说明有多少条后续事件无法到达
    （例如 `restoring session "…" up to seq 1078: 2 later event(s) are unreachable
    because its log has a hole`）。这样丢一条事件不会毁掉整段对话。
  - 想要完整记录，请在源机器上执行 `/vault export`（按持久化重写），或把会话再打开
    一次让插件补全，然后再复制。
- **持久化里"已存在"但更短的会话会被检查。** 恢复只导入"持久化里没有"的会话，但
  *已存在不等于完整*：同一段对话在另一台机器上继续过（工作区文件夹通过 Syncthing /
  OneDrive 等同步，保险库记录被同步过来，而会话存储 `~/.dsh/sessions` 是每台机器各自
  的），或者日志被崩溃截断，都会留下一个很短的会话把保险库内容永久挡住。插件会在
  启动和 `/vault restore` 时比较两者：
  - **存储里的日志是记录的真前缀**：把记录多出来的连续事件**追加**进去，会话直接恢复
    完整（会写入 `info` 日志说明补了多少条）。
  - **已经分叉**（后面的事件对不上，例如中间插入了新的"恢复"标记或别的命令）：**不拼**，
    因为把旧历史接在新事件之后会伪造出从未发生过的顺序。此时只记录一条明确警告并给出
    处理办法：`session "…" holds 49 of 1587 vaulted event(s) but diverged at seq 40, so
    it cannot be extended; delete this session in DSH and run /vault restore to rebuild it
    from the vault`，`/vault restore` 的回复里也会说明需要重建几个会话。
  - 为了不拖慢启动，启动时的比较以"存储产物远小于记录"为门槛（约 8 倍）；`/vault
    restore` 会强制逐个比较。
- **缺失的图片附件会被标记为"已卸载"。** 保险库镜像的是会话日志，**不含附件二进制**
  （图片按内容寻址存放在 `<DSH_HOME>/attachments/v1/objects/`）。会话被复制到另一台
  机器后，日志里的图片引用仍在、字节却不在，而宿主会在发请求前逐个读取这些图片——
  读取失败会以与文件无关的 `DeepSeek Messages transport failed` 形式报错，导致**每一轮
  都失败**。插件在会话打开时会检测这种缺失，并按 DSH 自己的机制追加一条
  `image/offload` 事件，把该图片替换为文本占位；对话随即恢复可用，缺的只是那几张图。
  重新打开会话（或重启应用）即可触发这次修复。

  > 这是已知边界：**图片/附件不随保险库迁移**。需要完整保留图片时，请把
  > `<DSH_HOME>/attachments/v1` 一并复制。
- **图片附件会先按"字节相同"从工作区找回，再考虑卸载。** 附件的 id 就是图片字节的
  sha256，所以工作区里任何一个**字节完全相同**的图片文件都"就是"那张图——路径和文件名
  都可以不同。恢复或打开会话时，插件会在工作区内扫描图片文件（限深度 6、上限 4000 个，
  先按大小筛选再逐一比哈希），命中就复制回附件库，原样恢复；只有确实找不到相同字节的
  图片才会被标记为"已卸载"。这意味着：把图片文件放进工作区（任意子目录、任意名字）再
  打开会话，就能把图找回来。

## 配置

保险库本身无需配置：插件以空 `config` 插入；保险库目录名（`dsh-session-vault`）
和 JSONL 格式是固定的，以保证不同机器之间的保险库可以互换。仅自动更新有三个可选
配置项（见「自动更新」）：`updateCheck`、`updateCheckIntervalMs`、
`updateInitialDelayMs`。

每个保险库的 `workspace.json` 还带有 `kind: "dsh-vault"` 标记，因此插件按内容
识别保险库，而不只依赖目录名。

## 兼容性

- 需要 DSH `>=0.4.0-rc.2 <0.5.0`（`engines.dsh`）；装到更早的 0.3.x 运行时上会
  被插件管理器以不兼容拒绝。
- 0.4 起工作区不再自带目录：工作区记录只有 `title`、`defaultEnvironmentId` 和
  `sessionIds`，目录放在存储域的 `environments` 表里。插件因此改为通过
  `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 读取主目录；
  该 id 缺失（例如读取过程中工作区被删除）时只跳过这一个工作区并记警告，不会中断
  整轮恢复/导出。
- 同一个目录现在可以对应多个工作区（`defaultEnvironmentId` 不同）。保险库以目录为
  单位，所以恢复和导出时同一目录只处理一次。
- `attachSession` 不再比对会话的 `cwd`：任何已存在的会话都可以挂到工作区，只有已被
  另一个工作区记账的会话会以 `WorkspaceSessionOwnedError` 被拒绝。

## 开发

```sh
# 语法检查，然后跑自动更新的测试
npm run check
npm test
```

插件是无第三方依赖的 ESM（`lib/index.js` + `lib/vault.js` + `lib/update-check.js`），
无需构建步骤；DSH 宿主包作为 peer 依赖。它导出 `apply`、`inject`、`name`，并由
bundle 层 `cordis.patch.yml` 插入到 profile 组合中。JSONL 格式是自包含的、独立于
harness，因此 `lib/vault.js` 可直接做单元测试。

## License

MIT
