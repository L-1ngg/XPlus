# XPlus 架构与设计说明

本文档概述 XPlus 的模块边界、存储分层、跨环境安全校验以及核心状态机设计。

## 1. 整体架构

XPlus 采用 **Manifest V3 + WXT + TypeScript（严格模式）+ 原生 DOM/CSS** 构建，不引入前端运行时框架，也不依赖外部服务端或 X 私有接口。

```mermaid
flowchart LR
  Native["X 原生页面"] --> Adapter["x-adapter / capture"]
  Adapter <--> Worker["background Service Worker"]
  Worker --> History["IndexedDB：90 天浏览历史"]
  Worker --> Session["storage.session：推荐批次元数据"]
  Worker --> Settings["storage.local：全局功能设置"]
  Worker <--> Pages["独立历史页 / 设置页 / 弹窗"]
  Adapter <--> FeedUI["feed-view：同级 DOM 回放与悬浮工具栏"]
  Adapter <--> InPageHistory["history-panel：侧栏卡片与内置历史标签"]
  Isolated["share-bridge (ISOLATED)"] <--> Main["clipboard.content (MAIN)"]
  Main --> NativeCopy["X 原生 Copy link"]
```

## 2. 存储分层与容量控制

不同生命周期的数据严格隔离在不同存储介质中，避免单个存储区膨胀或跨生命周期污染：

| 存储介质 | 存放内容 | 生命周期与容量策略 |
|---|---|---|
| **页面内存 (`FeedView`)** | 原生推荐推文 cell 节点引用、推文 ID 顺序及滚动坐标 | 仅当次页面访问有效，最多保留 **20 批**；整页刷新、离开首页、切换账号或关闭开关立即释放引用。 |
| **`chrome.storage.session`** | 推荐批次事务元数据、当前浏览器会话 ID、各标签页模块运行状态 | 浏览器会话级；单批最多 200 条 / 1 MiB，全局元数据预算 6 MiB，会话总占用达 8 MiB 软上限时自动淘汰最早未展示批次。 |
| **`IndexedDB` (`xplus-history`)** | 按 `@handle` 隔离的结构化推文快照、浏览时间戳、删除屏障 | 持久化保留最近 **90 × 24 小时**（按 `lastSeenAt` 计算）；单条快照上限 128 KiB，全部账号共享 **100 MiB** 预算。 |
| **`chrome.storage.local`** | 功能开关与浏览历史记录策略（带递增 `revision`） | 浏览器本地持久保存；乐观并发校验（`expectedRevision`）防止多页面覆盖。 |

## 3. 身份挑战与角色权限边界

后台 Service Worker 不信任仅有相同 `sender.id` 的消息，而是根据发送者页面路径、顶层 `frameId === 0`、`tabId` 与 `documentId` 划分严格角色：

1. **角色隔离**：
   - `HISTORY_QUERY`、`HISTORY_DELETE`、`ACCOUNTS_LIST` 与流式导出 Port 仅允许扩展自身的 `/history.html` 调用；X 页面内容脚本即使被干扰也无法跨账号查询或删除历史。
   - X 内容脚本通过 `HISTORY_RECENT` 读取页内历史面板数据时，后台会向该标签页顶层内容脚本发起一次性随机 `challenge`（`VERIFY_PAGE_CONTEXT`），确认页面当前登录账号与请求账号一致后才返回数据。
2. **页面访问上下文（`CaptureContext`）与删除屏障（`DeleteFence`）**：
   - 每次有效页面访问建立 `CaptureContext` 时记录当前账号的 `deleteEpochAtStart`。
   - 单条/批量删除或清空账号历史时递增 `deleteEpoch` 并写入 `deleteFences`（或推进 `clearEpoch`）。
   - 删除前已打开的旧页面即使因滚动、重绘或重试再次上报同一推文，也会因 `deleteEpochAtStart < fence.epoch` 被拒绝（`DELETED_IN_THIS_VISIT`），确保已删记录不会被旧页面复活；而在后续新打开的访问中再次浏览仍可正常记录。

## 4. 首页推荐回溯设计

X 首页采用动态定位的虚拟列表。若直接向实时虚拟列表回写旧节点或覆盖父容器高度，原站的异步定位更新会导致卡片严重重叠。XPlus 采用 **实时容器隐藏 + 同级普通流列表回放**：

- **实时列表保活**：回看旧批次时，实时 timeline 保留在原位并通过可撤销样式（`position: absolute; visibility: hidden; height: 0; overflow: hidden` 及锁定宽度）隐藏，不拆空实时节点，不影响 X 自身后台更新。
- **同级普通文档流回放**：在原 timeline 旁挂载同级回看容器，放入缓存的原 cell 节点并重置外层虚拟定位（`position: relative; transform: none; top: auto`），使图文卡片按自然高度排列且保留现存 DOM 状态。
- **两阶段局部刷新事务**：点击“换一换”时依次执行 `FEED_PREPARE_REFRESH` → `FEED_CLAIM_REFRESH` → 滚回顶部记录基线并触发原生 `AppTabBar_Home_Link` → 观察到推文序列变化/节点整体替换/加载完成后执行 `FEED_COMMIT_REFRESH`。仅在成功提交后才截断旧前进分支；超时或取消则完整保留原有批次与前进分支。

## 5. 原生分享链接清理桥接

由于内容脚本默认运行在 `ISOLATED` 环境，无法直接包装页面脚本调用的 `navigator.clipboard.writeText`，分享清理由双脚本协作完成：

- `clipboard.content.ts`（`MAIN` 环境）：仅在检测到可信用户事件点击推文分享按钮并激活菜单内的“复制链接（Copy link）”后，建立 1 秒有效的一次性 `armed` 状态（绑定目标 `postId`），在写入剪贴板前仅移除目标推文链接中的 `a`、`s` 参数。
- `share-bridge.ts`（`ISOLATED` 环境）：持有开关状态并以 5 秒周期续期 10 秒有效租约。关闭开关或扩展停用/重载失联后，租约到期自动停止转换，确保原生复制行为不受残留包装影响。
