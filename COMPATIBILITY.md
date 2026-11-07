# 1.1.0 兼容性与验证说明

## 已审查目标

- 插件：`dsh-session-delete-button@1.1.0`。
- 宿主：**DSH `0.2.2-rc.1`，Windows x64**。
- 依赖：Cordis `4.1.0`、Typert Protocol `0.2.2-rc.1`、Koffi `3.1.1`。
- 本地验证环境：Node.js `24.21.0`、pnpm `11.28.5`。
- 上游基础提交：`73ea417`；本次修改不会自行创建提交、标签、推送或 npm 发布。

这是一个精确版本适配，而不是关闭安全检查。其它 DSH 预发行版、稳定版、平台或后端需要重新审查。[包清单](<package.json>)保留精确的 `engines.dsh`，没有使用通配范围或版本豁免。

## 对照的实际运行时边界

| 边界 | 0.2.2-rc.1 事实与处理 |
| --- | --- |
| Cordis 生命周期 | 采用 `4.1.0`。会话关闭仍选择 `agentLoop.lifecycle(id)` 的完整拥有者效果，不直接销毁 Agent fiber；以真实 Cordis 账本复验。 |
| SessionStore | 新版使用 `announcement: pending / dispatching / complete / failed`，不能再读取旧 `announcing` 布尔值。裸会话必须完成发布且无追加/待卸载操作才能关闭。 |
| 提醒数据 | 域版本为 `2`，兼容读取版本 `1`；宿主解码后给出 `target`，不再以顶层 `sessionId` 表示归属。 |
| 提醒写入 | 现有会话目标验证存在性；`new_once` 允许尚不存在的预留身份；`new` 不要求旧会话存在。删除围栏会复核异步查询前后的目标和待投递身份。 |
| 提醒清理 | 在 Schedule 串行队列内调用拥有者的 `removeRows`，经域的 `deleteMany` 批量删除。错误沿宿主通知边界传播，不伪装成功。 |
| 提醒所有权 | 只删除目标绑定到所选会话的任务；`involvedSessionIds` 和历史投递不构成所有权。保留独立宿主任务和投往其它会话的任务及其历史副本。 |
| 待投递目标 | 即使任务已暂停，仍指向所选会话的 `pendingDelivery` 也会使删除失败；先由用户删除/改目标，避免之后重新创建被删身份。 |
| 日志与索引 | JSONL 格式仍为 v4；SQLite application ID `1146308689`、schema `8`。保持宿主日志租约、索引串行队列、FTS 重建和 WAL 截断。 |
| 子代理与工作区 | 保留 `origin: subagent` 所有权边界，不把独立 fork 当作归属后代；不修改项目文件。 |
| 浏览器入口 | 保留宿主的会话行动插槽、Tooltip、独立 Remote namespace 注入和预构建入口。无需新建 Web 服务。 |

审查依据是当前已安装 DSH 的实现副本，而非仅依赖旧版本的 mock。测试安装的 Cordis、Session、Schedule、Typert Protocol 主要实现内容与该宿主副本的 SHA-256 均相同。

具体改动在[运行时适配器](<runtime-adapter.js>)与[删除引擎](<core.js>)。共享附件不能证明跨 profile 独占时全部保留，因此不再读取全部无关会话全文去尝试证明本次根本不会执行的附件回收。确认计划还加入父会话、格式、种子和委派深度，避免同一组 ID 发生归属变化后继续使用旧确认。

## 自动化验证

**67 项测试通过，无跳过：**

| 测试组 | 数量 | 验证内容 |
| --- | ---: | --- |
| [删除与宿主保护](<tests/deletion.test.mjs>) | 39 | 原生隔离目录删除、项目/fork 保留、竞态拒绝、junction、完整提醒行清理、SQLite FTS/WAL、附件扫描优化。 |
| [UI 交互](<tests/client-ui.test.mjs>) | 12 | 确认、取消、禁用状态、重复点击、异步回包和部分失败。 |
| [Remote 注入](<tests/client-remote.test.mjs>) | 1 | 真实 Cordis `4.1.0` namespace 注入与撤销清理。 |
| [新版运行时兼容](<tests/runtime-compat.test.mjs>) | 15 | 官方 SessionStore、提醒 v2 解码器、批量拥有者方法、Cordis 效果账本及新增保护。 |

复验命令：

```sh
pnpm install --frozen-lockfile --ignore-scripts --node-linker=hoisted
pnpm run build
pnpm run check
pnpm test
pnpm pack --pack-destination artifacts
```

[发布检查](<scripts/verify-package.mjs>)还检查清单、精确依赖、脚本语法、客户端生成产物同步、资源和个人路径/私钥泄漏。测试依赖仅用于开发，不进入安装包的生产依赖树。

## 验证边界

- 所有删除测试只操作随机隔离夹具，不打开或删除用户的真实会话。
- 官方 Schedule 方法通过内存夹具调用，不启动计时器、不真正创建提醒、不投递消息。
- UI 自动化不是当前桌面页面的像素或点击验收。
- 本次源码适配不自动卸载/安装当前 profile 的插件，也不修改已安装 DSH。实际启用时仍由适配器预检当前服务与存储布局；失败就拒绝删除。
- 共享附件、独立 fork、独立宿主任务中的历史副本以及外部备份不属于会话专属删除范围，不应把本插件当作安全擦除工具。

## 升级操作

先在插件管理器停用并卸载不兼容的 `1.0.0`，再安装本次 `1.1.0` 的本地 `.tgz`。核对 DSH 版本、启用结果和预检日志，然后刷新已有页面。不要给予旧版本豁免，也不要同时启用多个会话删除插件。

完整使用与安装说明见 [README](<README.md>)；安全边界见[安全策略](<SECURITY.md>)。远程仓库在维护者发布本次修改前仍可能只有旧版，重新从 GitHub 安装不等于使用本地新包。
