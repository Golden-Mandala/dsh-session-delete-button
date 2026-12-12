<p><img src="./icon.svg" width="48" height="48" alt="dsh-session-delete-button icon"></p>

# dsh-session-delete-button

**在 DeepSeek Harness 中永久删除空闲会话，而不是仅仅归档。**

在侧栏会话行的「归档」与「置顶」之间增加删除按钮。删除真实的本地会话日志、归属子代理记录、缓存和会话专属临时文件，**保留项目工作区和独立分叉**。

> **宿主版本范围：Windows x64 / DSH `>=0.2.2-rc.1 <0.2.3-0`。**
> 从 `0.2.2-rc.1` 到 `0.2.2` 正式版可以通过版本检查（包括 `0.2.2-rc.5`）。适配器的审查基线仍是 `0.2.2-rc.1`；启动时仍会检查后端、生命周期和索引结构。通过预检不代表后续版本的内部行为都已验证。
>
> **永久删除不可撤销，没有回收站。** 使用前请自行备份重要记录。文件移除并不等于 SSD、内存或备份的安全擦除。

## 功能

- 侧栏直接删除，不替换原有归档、置顶或新建功能。
- 未运行、已结束、已归档的普通会话均可删除；运行中的会话及归属子代理禁止删除。
- 普通 hover：「仅删除会话信息，保留工作区文件」；运行中 hover：「正在运行的不能删除」。
- Hover 使用归档同款 DSH Tooltip，沿用主题的背景和圆角，支持禁用按钮提示。
- 透明、不模糊的确认遮罩；仅展示标题、会话 ID、会话数量与日志文件统计。
- 一次点击「确认删除」执行，无需输入文字或勾选声明。
- 完整成功后自动关闭弹窗；失败或部分完成保留原因，不再弹出成功结果页。
- 提供共用代理工具 `session_records`；代理删除仍必须取得真实用户的确认。

## 替换锁定单一 DSH 版本的旧包

如果插件管理器仍提示要求 DSH `0.2.1-rc.5` 或精确的 `0.2.2-rc.1`，说明正在使用旧包。**不要设置版本豁免或强制启用。**

1. 等待正在执行的删除结束，在插件管理器停用并卸载旧包。
2. 安装本版本生成的 `.tgz`，或安装已构建且会长期保留的本地项目目录。
3. 本版本为 `1.1.1`；请核对详情中的宿主版本范围，并确认预检通过且已启用。如果预检拒绝，应排查原因而不是绕过检查。
4. 按宿主提示应用更改，刷新原有 DSH 页面。无需另开 Web 服务。

直接重新安装 GitHub 仓库只会得到远程已有的内容；在包含新版范围的提交发布前，请使用本地安装包。

### 本次修复与优化

- **1.1.1：修复无子会话时无法删除。** DSH `0.2.2-rc.5` 用根级 `drainDescendants(parents)` 取代了按父会话逐个排空的 `drainChildren(parent, children)`；旧代码在还没有确认是否存在归属子会话之前就要求 `drainChildren`，于是任何会话都会以 `unsupported-runtime` 失败。现在只有确实存在归属子会话时才要求排空接口，并优先使用 `drainChildren`、缺失时改用 `drainDescendants`；两种接口都不存在时仍然 fail closed，不删除任何数据。
- 升级 Cordis 到 `4.1.0`、Typert Protocol 到 `0.2.2-rc.1`，同步锁文件和真实注入生命周期测试。
- 适配新版提醒任务的 `target`：区分现有会话、预留新会话和每次新建会话，不再误用旧 `sessionId` 字段阻断正常提醒写入。
- 通过提醒拥有者的原子批量接口清理专属任务；不因创建者/通知关联而误删独立宿主任务。
- 使用 SessionStore 的 `announcement` 状态机，在发布尚未完成、正在分发或失败时拒绝卸载。
- 防止预留提醒在删除后重新建立同名会话，并在确认计划中核对父会话、种子和委派深度。
- 共享附件保持保留策略，不再为了保留这些对象而读取所有无关会话的完整日志。

兼容性依据、验证边界和复验方法见 [兼容性说明](<COMPATIBILITY.md>)。

## 安装

### 桌面 GUI

在当前 profile 的插件管理器中安装项目目录，或安装由本项目生成的 `.tgz` 包，然后启用插件。界面资源更新后刷新现有 DSH 页面即可，不需要启动另一个 Web 服务。

使用本地源码目录安装前，先按下方「开发与测试」执行依赖安装、构建和检查，确保依赖与 [client.js](<client.js>) 已准备好；不要依赖被禁用的安装钩子替你生成入口。

**目录安装可能采用链接方式。** 请保留安装时使用的目录及其依赖；移动或删除该目录可能使插件失效。希望与开发目录独立时，优先使用 `.tgz` 安装包。

### GitHub 或本地安装

如果你的 DSH 环境提供 `dsh` CLI，可使用以下方式；将 profile 和本地路径替换为自己的值：

```sh
# GitHub 仓库；需要可复现安装时，请在末尾固定已审查的 tag 或 commit
dsh plugin --profile desktop add github:Golden-Mandala/dsh-session-delete-button

# 本地目录
dsh plugin --profile desktop add file:C:/path/to/dsh-session-delete-button

# 独立安装包
dsh plugin --profile desktop add C:/path/to/dsh-session-delete-button-1.1.1.tgz
```

安装后在插件管理器确认已经启用，按 DSH 提示应用配置并刷新页面。没有 CLI 的桌面环境请使用插件管理器；不要手工编辑 profile 的插件清单。

从旧包名 `dsh-session-delete` 迁移，或已经安装其它会话删除插件时，**先停用并卸载旧包**，再安装本插件。`dsh-session-delete-button` 是新的包与 Bundle 标识，DSH 不会自动用它覆盖旧包；同时启用会造成重复入口或共用工具冲突。

## 使用

1. 鼠标移到要删除的会话行，点击红色垃圾桶。
2. 核对标题、会话 ID、会话/子会话/当前活动数量，以及日志文件数量和大小。
3. 点击「确认删除」。完整成功后弹窗自动关闭，列表随宿主通知更新。
4. 如果失败或部分删除，保留的弹窗会展示原因；不要把部分完成当作已经清理干净。

取消或 Escape 不会执行删除；删除进行中不能关闭弹窗或重复提交。

仍有活动提醒绑定到目标会话时，请先在提醒管理中暂停或处理该任务。若返回 `SCHEDULE_PENDING`，说明独立任务仍为该会话保留了一次待投递身份；请先删除或修改该提醒的目标，单纯暂停任务不会清除这个预留。插件不会为了让删除成功而擅自停止工作或删除独立任务。

「当前活动」统计指**已加载/驻留的对象**，不等于「正在运行」。运行判断另外检查模型生成、工具/交互等待、maintenance、后台任务与归属子代理。宿主在预览、关闭任务准入后及文件移除前都会复核，不能绕过 UI 强行删除运行中的目标。

## 删除范围与明确保留

| 数据 | 行为 |
| --- | --- |
| 所选会话及 `origin: subagent` 归属后代的 JSONL 日志目录 | 删除，包括该目录内历史版本、备份和会话本地文件 |
| 会话哈希命名的本地 spill 临时输出 | 删除；不按日志中的任意文件路径执行删除 |
| 投影 KV、历史准备缓存、冷日志备忘、迁移准备状态 | 清理所选会话的记录 |
| 以所选会话为 `session` / `new_once` 目标的提醒 | 清理完整 task 行，包括停用提醒及该任务的投递历史 |
| 投往其它会话或每次新建会话的独立宿主提醒 | **保留**，即使创建者、通知关联或历史投递涉及被删除会话；这些共享任务内的历史副本不在本次删除范围 |
| 工作区的会话引用、归档和置顶记账 | 移除所选会话的引用，保留工作区本身 |
| SQLite 搜索数据 | 使用索引拥有者的串行队列清理，执行 secure-delete、FTS 重建、VACUUM 与 WAL 截断 |
| 项目源码、文档、工作区目录及其文件 | **保留** |
| 独立 fork 及其复制历史、子分支 | **保留**，不沿运行时 ancestry 越过所有权边界 |
| 共享附件、图片及派生对象 | **保留**；当前 DSH 没有可证明跨进程/配置全局独占的 GC 事务 |
| 云端上传、外部备份、文件系统快照 | 不处理，无法撤销这些副本 |

## 安全边界

- 删除 RPC 仅允许已登录 owner。准备凭据绑定当前浏览器连接，三分钟有效、单次使用；失败后同样不能复用。
- 不提供自定义删除根、任意路径或跳过确认的配置。
- 使用 Windows no-reparse 句柄锁定已经核对的目录与祖先，按物理身份移除，不对重新解析的路径直接递归删除。
- 目录链接、junction、路径别名、特殊文件和无法证明独占的硬链接会被拒绝。
- 使用 DSH 的 Windows 日志租约；其它进程占用日志时拒绝清理。
- 旧格式物理日志及相关分叉需要先由 DSH 正常打开，完成格式 v4 升级。
- 子会话从叶子到父级移除；子目录失败时保留父记录用于核对和重试。
- 任何日志、缓存、索引/WAL 或最终验证失败都返回错误或 `partial`。
- 已经关闭的空闲生命周期不会自动恢复；删除前的归档/置顶状态会尽量恢复，恢复失败同样明确报告。

更多安全报告说明见 [SECURITY.md](<SECURITY.md>)。

### 代理工具

`session_records` 默认只预览。`action: delete` 必须向真正的人提问，不能通过 `confirmed: true`、token 或额外参数跳过确认。归属子代理不能发起此人工确认。代理工具不能删除调用会话或其祖先；这些目标请通过侧栏处理。

## 开发与测试

推荐 **Windows x64、Node.js 24 与 pnpm 11.28.5**。全部运行依赖已精确声明，使用预编译的 Windows Koffi 包，不需要运行其安装脚本或另建原生测试依赖目录。

[pnpm-workspace.yaml](<pnpm-workspace.yaml>) 只选择仓库根项目，固定 hoisted 布局并禁用执行脚本前的隐式重装；不设置 registry、个人缓存路径或凭据。依赖安装仍显式使用 `--ignore-scripts`，打包前的本项目构建/校验钩子则保留。

```sh
pnpm install --frozen-lockfile --ignore-scripts --node-linker=hoisted
pnpm run build
pnpm run check
pnpm test
```

- `build` 将纯共享 wire 描述符嵌入浏览器入口；Host 与 Client 使用同一份严格契约。
- `check` 检查语法、清单、资源、包名、模块标识与生成产物同步。
- `test` 使用 Node 内置测试框架，不连接真实 DSH profile。
- GitHub Actions 在 Windows / Node.js 24 执行检查、测试与打包。

仓库保留 **67 项回归测试**：39 项删除/宿主保护测试、12 项 UI 交互测试、1 项真实 Cordis 注入生命周期测试，以及 15 项 DSH `0.2.2-rc.1` 兼容性测试。兼容性测试直接使用官方 SessionStore、提醒 v2 解码器和批量清理方法、Cordis `4.1.0` 效果账本；不会启动提醒计时器或加载真实 profile。原生删除、junction/祖先调换及 SQLite FTS/WAL 验证使用随机隔离夹具；UI 测试使用实际 lazy factory 和确定性 React/dialog 夹具，**不等于浏览器像素或点击验收**。

不会加载或删除现有真实会话。不要将测试夹具路径替换为自己的 DSH 会话存储目录。

## 打包与发布

```sh
pnpm pack --pack-destination artifacts
```

打包前自动构建并检查，生成 `dsh-session-delete-button-1.1.1.tgz`。安装包只含运行入口、契约、适配器、元数据、图标、README 与许可证；**不含测试、开发脚本、依赖缓存、调试记录或会话历史**。GitHub 源码仓库则保留必要的测试、构建脚本和锁文件。

将**本目录作为 GitHub 仓库根目录**上传，不要上传上一级开发工作区或安装的依赖目录。发布新版本时建议创建对应 tag，并让使用者固定已审查的 tag 或 commit；本项目不会自动创建提交、标签或推送。

## 卸载

等待删除操作结束后，在插件管理器停用并卸载；CLI 环境也可使用：

```sh
dsh plugin --profile desktop remove dsh-session-delete-button
```

卸载不会恢复已经删除的会话，也不会删除项目工作区。

## English

**dsh-session-delete-button** permanently removes idle DeepSeek Harness sessions and their owned subagents. It keeps project workspaces, independent forks and unverified shared attachments. Running work is rejected rather than stopped for deletion.

The manifest admits **Windows x64 / DSH `>=0.2.2-rc.1 <0.2.3-0`**. The audited baseline is `0.2.2-rc.1`; later builds in range must still pass runtime preflight and are not thereby audited. One explicit confirmation is required; successful deletion closes the dialog automatically. Partial failures stay visible. There is no recycle bin, and file deletion is not secure erasure.

The repository includes the prebuilt Client entry, a shared strict wire contract, build/package checks and 67 isolated regression tests, including the official DSH 0.2.2-rc.1 SessionStore/Schedule APIs and Cordis 4.1.0. Dependencies are installed with scripts disabled. Independent Host-wide reminders and their saved history remain outside session-owned deletion. Do not run destructive tests against real session storage or enable multiple session-deletion plugins together.

## License

[MIT](<LICENSE>)。Koffi 也是 MIT 许可，第三方依赖遵循各自许可。
