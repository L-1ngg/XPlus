<div align="center">
  <img src="public/icon/icon.svg" width="72" height="72" alt="XPlus Logo">
  <h1>XPlus</h1>
  <p>保持 X (Twitter) 原生观感的本地浏览增强扩展：首页推荐回溯、90 天本地浏览历史、可选页面净化与原生分享链接清理。</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
    <img src="https://img.shields.io/badge/manifest-v3-success.svg" alt="Manifest V3">
    <img src="https://img.shields.io/badge/chromium-120%2B-1d9bf0.svg" alt="Chromium 120+">
  </p>
</div>

---

## 功能特性

| 模块 | 功能说明 |
|---|---|
| **首页推荐回溯** | 在“为你推荐（For you）”提供悬浮 **换一换 / 上一批 / 下一批** 控件。通过原站局部刷新更新推荐（不整页刷新、保留发帖草稿与侧栏），并在当前访问内缓存最多 **20 批** 原生推文节点，随时前后回看刚刚刷走的内容。 |
| **90 天本地浏览历史** | 支持 **“只记录打开过详情的推文（默认）”** 与 **“记录所有看到的推文”** 两种策略，按当前登录账号自动隔离保存最近 90 天记录。支持侧栏“最近浏览”卡片、页内“浏览历史”标签页，以及带关键词/作者/日期筛选、批量删除与 `.jsonl` 导出的独立历史管理页。 |
| **可选页面净化** | 提供 **隐藏推广推文、隐藏趋势、隐藏推荐关注、隐藏订阅推广** 四个独立开关（默认关闭）。仅隐藏带明确标识的模块，保留搜索框等核心操作，关闭开关即刻恢复原站显示。 |
| **原生分享链接清理** | 开启后无需增加额外复制按钮，直接使用 X 原生分享菜单中的 **复制链接（Copy link）** 即可自动移除 `a`、`s` 追踪参数，保留原帖地址与其他查询参数，不影响日常复制正文或选中文本。 |

---

## 隐私与安全边界

- **100% 本地存储**：所有设置与浏览历史仅保存在当前浏览器本地（`chrome.storage.local`、`chrome.storage.session` 与扩展自身的 `IndexedDB`），无任何后端服务器、无遥测统计、不上传任何浏览数据。
- **最小权限原则**：仅申请 `storage` 与 `alarms` 两个基础权限；内容脚本仅运行于 `https://x.com/*` 与 `https://twitter.com/*` 顶层页面。
- **不触碰敏感接口**：不读取 `cookies`、不拦截网络请求、不主动调用 X 私有 API、不申请剪贴板读取权限（`clipboardRead`）。
- **严格隔离**：多账号浏览历史按 `@handle` 分区存储；X 页内历史面板采用 Closed Shadow DOM 渲染，防止页面脚本读取历史节点。

> 说明：浏览历史仅保存推文结构化文本与头像/媒体预览 URL 引用（单条上限 128 KiB，全部账号共享 100 MiB 正文预算），展示远程图片或打开原帖时仍会产生常规浏览器网络请求，并非离线媒体归档工具。

---

## 安装使用

### 方式一：下载构建包安装（推荐）

1. 前往 [Releases](https://github.com/L-1ngg/XPlus/releases) 下载最新版本的 `xplus-x.y.z-chrome.zip` 并解压到本地固定目录。
2. 在浏览器地址栏打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启右上角 **开发者模式**。
3. 点击左上角 **加载已解压的扩展程序**，选择刚才解压出的目录。
4. 打开或刷新已登录的 `x.com` 页面即可生效。

### 方式二：从源码构建

环境要求：[Node.js](https://nodejs.org/) `>= 22`、[pnpm](https://pnpm.io/)。

```bash
git clone https://github.com/L-1ngg/XPlus.git
cd XPlus

pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

构建完成后，在浏览器扩展管理页开启开发者模式，加载项目下的 `.output/chrome-mv3` 目录即可。如需生成发布压缩包可执行 `pnpm zip`。

---

## 兼容性说明

- **浏览器支持**：Chrome 120+，以及同内核 Chromium 桌面浏览器（Microsoft Edge、Brave、Arc 等）。暂不支持移动端浏览器或 Firefox。
- **X 界面语言支持**：完整适配 **简体中文**、**繁体中文** 与 **English** 界面。其他语言界面下，依赖界面文案识别的部分增强会自动降级并保留原站行为。
- **推荐回溯与浏览历史的区别**：
  - **首页推荐回溯** 面向“刚刷新就不见了”的瞬时回看需求，原节点缓存仅在当前标签页的当次访问内有效（整页刷新、离开首页或关闭标签页后清空）。
  - **推文浏览历史** 面向跨会话长期检索，持久化保留最近 90 天，关闭浏览器后依然可查、可删、可导出。

---

## 开发命令与项目结构

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 启动 WXT 开发模式（Chrome） |
| `pnpm check` | 运行 TypeScript 严格模式类型检查 |
| `pnpm test` | 运行单元与存储状态机测试（基于 `tsx` + `fake-indexeddb`） |
| `pnpm build` | 构建生产版本到 `.output/chrome-mv3` |
| `pnpm zip` | 打包可分发的 `.output/xplus-<version>-chrome.zip` |

```text
XPlus/
├── entrypoints/
│   ├── background.ts          # 后台 Service Worker：身份挑战校验、RPC 分发、定时过期清理
│   ├── x.content.ts           # X 页面主内容脚本（ISOLATED）：DOM 观察、采集与视图挂载
│   ├── clipboard.content.ts   # 原生复制链接清理脚本（MAIN）：受租约约束的剪贴板参数清理
│   ├── popup/                 # 扩展工具栏弹窗（快捷开关与当前页面状态）
│   ├── options/               # 完整设置页与本地存储占用概览
│   └── history/               # 独立浏览历史检索、批量删除与 JSONL 导出页
├── modules/
│   ├── x-adapter.ts           # X 页面选择器、账号/路由识别与推文结构化提取
│   ├── capture.ts             # 可见性判定（IntersectionObserver）、防重与分批上报
│   ├── history-store.ts       # IndexedDB 历史存储、90 天过期策略与删除屏障（Delete Fence）
│   ├── feed-store.ts          # 首页推荐批次状态机与局部刷新事务控制
│   ├── feed-view.ts           # 悬浮回溯工具栏与同级普通 DOM 列表回放视图
│   ├── history-panel.ts       # X 右侧栏“最近浏览”卡片与内置历史标签页融合
│   ├── clean-page.ts          # 可恢复的推广推文与侧栏模块隐藏
│   ├── share-bridge.ts        # ISOLATED <-> MAIN 跨环境租约状态桥接
│   └── ui.ts / ui.css         # 扩展页面与卡片公共组件样式
├── shared/                    # 公共类型定义、RPC 协议、运行时参数校验与 URL 工具
├── tests/                     # URL 处理、协议校验、推荐状态机与历史数据库测试
└── docs/architecture.md       # 核心架构与状态机设计说明
```

更多关于事务一致性、删除屏障与推荐刷新状态机的技术细节，请参阅 [docs/architecture.md](./docs/architecture.md)。

---

## 开源协议

本项目全部代码与图标资源均为独立实现，基于 [MIT License](./LICENSE) 开源。
