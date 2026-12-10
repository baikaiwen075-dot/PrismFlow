# PrismFlow 设计与动效规范（参考 dinggao.design 与 Apple iOS HIG）

本文档基于对 [dinggao.design](https://dinggao.design) 站点、组件工作台与移动应用套件（Aurum / Still）的实测拆解沉淀而成。所有视觉感受、交互动作、动效曲线与尺寸间距均以精确数值定义，用于指导 PrismFlow UI 的统一实现。

---

## 1. 视觉语言（Visual Language）

### 1.1 色彩与表面（纯白与苹果浅灰交替体系）

设计遵循**浅色原生优先**原则：禁止默认深色背景、禁止霓虹光晕、禁止多余装饰网格线，以 `#FFFFFF` 与 `#EFEFF4` 交替建立清晰的信息层级。

| Token | 精确色值 | 用途 |
| --- | --- | --- |
| `--canvas-white` | `#FFFFFF` | 纯白主表面、交替展示格（偶）、弹出卡片、激活分段胶囊、表单输入底座 |
| `--canvas-gray` | `#EFEFF4` | 苹果浅灰底布、交替展示格（奇）、侧栏与分组背景底色 |
| `--surface-subtle` | `#F5F5F7` | 分段控件轨道、轻量按钮底色、表头与次级容器 |
| `--surface-hover` | `#E8E8ED` | 轻量按钮与列表行悬停态 |
| `--nav-pill` | `#F1F1F4` | 导航栏滑动胶囊底色 |
| `--ink-primary` | `#111111` | 主标题、主正文、核心读数 |
| `--ink-secondary` | `#6E6E73` | 次级标签、说明文字、未选中图标 |
| `--ink-muted` | `#86868B` | 占位符、辅助时间戳、次弱元信息 |
| `--accent` | `#007AFF` | iOS 原生蓝主强调色（连接按钮、活跃分组边框、主操作、焦点环） |
| `--accent-hover` | `#0066D6` | 主操作悬停态 |
| `--accent-optical` | `#0284C7` | 光学高光焦点环（来自 dinggao `--focus-ring`） |
| `--accent-soft` | `rgba(0, 122, 255, 0.10)` | 活跃标签/分组/导航淡蓝填充 |
| `--accent-border` | `rgba(0, 122, 255, 0.36)` | 活跃分组描边（对齐 v2rayN 选中分组框） |
| `--positive` | `#34C759` | iOS 开关开启态、已连接状态点 |
| `--positive-text` | `#0F8A5F` | 低延迟 `<150ms` 文本与标签（来自 Aurum `--positive`） |
| `--positive-bg` | `rgba(52, 199, 89, 0.12)` | 低延迟 / 已连接胶囊背景 |
| `--warning-text` | `#B25E09` | 中延迟 `150ms–399ms` 文本 |
| `--warning-bg` | `rgba(255, 149, 0, 0.14)` | 中延迟胶囊背景 |
| `--danger` | `#FF3B30` | 破坏性按钮、超时与高延迟强调 |
| `--danger-text` | `#D93829` | 错误提示文本（来自 Aurum `--danger`） |
| `--danger-bg` | `rgba(255, 59, 48, 0.10)` | 危险悬停与错误胶囊底色 |
| `--hairline` | `rgba(0, 0, 0, 0.065)` | Apple 风格极细分隔线（来自 Aurum `--line`） |
| `--hairline-strong` | `rgba(0, 0, 0, 0.12)` | 悬停描边与输入框轮廓 |

> 深色模式（可选切换）：仅当用户显式切换为 `dark` 时启用 `#090A0C` / `#141519` / `#1C1D22` 的克制无霓虹深色方案；默认及 `system` 优先呈现纯白 `#FFFFFF` 与 `#EFEFF4` 浅色体系。

### 1.2 材质与模糊（Materials）

| 组件 | 背景填充 | 模糊参数 |
| --- | --- | --- |
| 顶部吸顶状态栏 | `rgba(255, 255, 255, 0.85)` | `backdrop-filter: blur(24px) saturate(180%)` |
| 移动端底部导航栏 | `rgba(255, 255, 255, 0.88)` | `backdrop-filter: blur(22px) saturate(180%)` |
| 悬浮下拉菜单 / 弹窗 | `rgba(255, 255, 255, 0.94)` | `backdrop-filter: blur(24px)` |
| 模态遮罩 Backdrop | `rgba(17, 17, 17, 0.24)` | `backdrop-filter: blur(4px)` |

### 1.3 圆角体系（Border Radius）

| 层级 | 数值 | 对应组件 |
| --- | --- | --- |
| 全胶囊 `radius-pill` | `9999px` | Switch 轨道、连接主按钮、状态胶囊、滑动导航指示器 |
| 大卡片 `radius-card` | `22px` | 主容器卡片、Alternating Tile 单元格（参考 Aurum `22px`） |
| 弹窗/表单面板 `radius-sheet` | `20px` | 桌面居中 Dialog（移动端底部 Sheet 为 `24px 24px 0 0`） |
| 分段轨道 `radius-segment` | `12px` | Segmented Control 外轨（内滑块为 `9px`，间距 `3px`） |
| 标准控件 `radius-control` | `10px` | 按钮、输入框、搜索框、分组标签、菜单项 |
| 微标签 `radius-badge` | `6px` | 协议徽标、快捷键提示（如 `Ctrl+S`） |

### 1.4 阴影体系（Elevation & Hairline Shadows）

严禁发光阴影（glow），仅使用低透明度中性黑自然投影：

| 级别 | CSS `box-shadow` | 使用场景 |
| --- | --- | --- |
| `shadow-none` | `none` | `#EFEFF4` 灰格与平铺分组行 |
| `shadow-pill` | `0 1px 3px rgba(0, 0, 0, 0.08), 0 1px 1px rgba(0, 0, 0, 0.04)` | Segmented Control 激活白块 |
| `shadow-knob` | `0 2px 6px rgba(0, 0, 0, 0.16), 0 0.5px 1px rgba(0, 0, 0, 0.08)` | iOS Switch 白色圆钮 |
| `shadow-float` | `0 2px 12px rgba(0, 0, 0, 0.05)` | 悬浮工具条、白底微抬卡片 |
| `shadow-popover` | `0 10px 32px rgba(0, 0, 0, 0.10), 0 1px 3px rgba(0, 0, 0, 0.05)` | 二维码菜单、操作下拉框 |
| `shadow-sheet` | `0 24px 64px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06)` | 模态弹窗与分组编辑器 |

---

## 2. 核心组件交互动作规范（Core Interactive Actions）

每个控件仅承载**一个清晰、可感知的原生交互动作**：

| 组件 | 尺寸规格 | 核心交互动作 | 精确状态变化 |
| --- | --- | --- | --- |
| **iOS Toggle Switch** | 轨道 `46 × 26px`（内边距 `3px`），圆钮 `20 × 20px` | 点击切换开/关 | 轨道 `#E5E5EA -> #34C759`；圆钮 `translateX(0px -> 20px)`；按下瞬间圆钮宽拉伸至 `24px` 模拟弹性形变 |
| **Sliding Segmented Control** | 高度 `36px`（内边距 `3px`），选项高度 `30px` | 点击切换模式（规则 / 全局 / 直连） | 白色胶囊指示器带轻微过冲水平滑动至目标档位，`box-shadow: shadow-pill` |
| **Tactile Push Button** | 小 `32px` / 中 `36px` / 大 `44px` | 点击按压反馈 | 悬停提亮或微灰，按下 `scale(0.972)`，图标按钮按下 `scale(0.92)` |
| **Group Pill Tab（节点分组栏）** | 高度 `32px`，水平内边距 `12px`，`radius 10px` | 单击切换分组，右侧 `✏️` 打开分组管理 | 未选中透明无框；选中态白底 `#FFFFFF` + `#007AFF` `1.5px` 边框 + 淡蓝底 `rgba(0,122,255,0.08)` |
| **Popover Action Menu（扫码菜单）** | 最小宽 `236px`，行高 `40px`，`radius 14px` | 点击触发浮层展开 | 从 `translateY(-4px) scale(0.97)` 弹入，右侧淡灰展示快捷键 `Ctrl+S` |
| **Modal / Bottom Sheet** | 桌面宽 `min(540px, calc(100vw - 32px))` | 打开/关闭浮层 | 桌面居中 `translateY(10px) scale(0.965) -> 1`；移动端自底部滑入 |
| **Smooth Progress Bar** | 高度 `6px`，`radius 9999px` | 批量测速实时推进 | `#E5E5EA` 槽内 `#007AFF` 进度条平滑过渡 |
| **Sidebar Nav Item** | 高度 `40px`，图标 `18px`，`radius 10px` | 页面切换 | 激活项白底 `#FFFFFF` + `shadow-pill` + `#007AFF` 图标与主字色 |

---

## 3. 动效与物理参数（Animation & Motion Parameters）

遵循 dinggao.design 零外部动画库原则，全部使用原生 CSS 贝塞尔曲线与 60fps 阻尼数值：

### 3.1 缓动曲线与时长

| 动效类别 | 曲线（`cubic-bezier`） | 时长 | 适用对象 |
| --- | --- | --- | --- |
| 触感按压 `ease-press` | `cubic-bezier(0.22, 1, 0.36, 1)` | `160ms` | 所有按钮 `:active { scale(0.972) }`、卡片点击 |
| 图标微弹 `ease-icon` | `cubic-bezier(0.22, 1, 0.36, 1)` | `150ms` | 图标按钮 `:active { scale(0.92) }` |
| iOS 开关拨动 `ease-switch` | `cubic-bezier(0.22, 1, 0.36, 1)` | `200ms` | Switch 轨道色、圆钮位移与按压拉伸 |
| 胶囊弹簧滑动 `ease-spring-pill` | `cubic-bezier(0.22, 1.15, 0.36, 1)` | `320ms` | Segmented Control 滑块、导航与分组切换 |
| 弹窗进场 `ease-modal` | `cubic-bezier(0.22, 1.12, 0.36, 1)` | `260ms` | Dialog / Popover 缩放淡入 |
| 遮罩淡入 `ease-backdrop` | `cubic-bezier(0.22, 1, 0.36, 1)` | `180ms` | Modal 背景遮罩 |
| 微徽章弹出 `ease-pop` | `cubic-bezier(0.22, 1.35, 0.36, 1)` | `280ms` | 状态完成勾、Toast 提示、成功反馈 |
| 柔和悬停 `ease-hover` | `cubic-bezier(0, 0, 0.2, 1)` | `180ms` | 列表行悬停、输入框聚焦轮廓 |

### 3.2 物理弹簧等效参数（用于 CSS / JS 连续插值）

- **等效弹簧模型（iOS 默认紧致弹簧）**：`stiffness = 380`、`damping = 30`、`mass = 1`（阻尼比 $\zeta \approx 0.77$，极轻微过冲后迅速稳定，不拖沓）
- **分段胶囊 / 导航指示器**：`stiffness = 320`、`damping = 26`、`mass = 1`（对应 dinggao 五次核弹簧 `overshoot = 0.065`）
- **指数阻尼跟随（指针/实时曲线平滑）**：`damp(k, dt) = 1 - Math.exp(-k * Math.min(dt, 0.05))`，默认 `k = 13.5`
- **无障碍减动效**：`@media (prefers-reduced-motion: reduce)` 下全部过渡时长归零并禁用缩放位移

---

## 4. 布局与尺寸规则（Layout & Sizing Rules）

### 4.1 交替格网格规则（Alternating Tile Surface System）

概览与核心控制区采用 `#FFFFFF` 与 `#EFEFF4` 交替的无缝瓷砖格（**零网格边框线、零装饰线**）：

- **桌面端主控制网格**：`2 行 × 3 列`（总宽最大 `1180px`），单格最小尺寸 `320px × 168px`（自适应等宽），零外边框、零内分割线，通过相邻格 `#FFFFFF` 与 `#EFEFF4` 棋盘交替自然区分功能边界。
- **每格单一焦点原则**：
  - 格 1（`#FFFFFF`）：主连接开关（一键连接/断开）
  - 格 2（`#EFEFF4`）：路由模式分段控制器（规则 / 全局 / 直连）
  - 格 3（`#FFFFFF`）：系统代理 iOS 开关（Windows）或 分应用状态（Android）
  - 格 4（`#EFEFF4`）：TUN 虚拟网卡 iOS 开关
  - 格 5（`#FFFFFF`）：实时速率极简曲线（无网格线、无刻度冗余）
  - 格 6（`#EFEFF4`）：极速节点一键直连
- **移动端适配（`< 768px`）**：自动折叠为 `2 列` 或单列交替色块，单格最小高度 `132px`，底部保留 `64px + env(safe-area-inset-bottom)` iOS 风格毛玻璃 Tab Bar。

### 4.2 全局页面框架与间距档位

| 属性 | 数值 |
| --- | --- |
| 桌面左侧边栏宽度 | `224px`（收起态 `72px`），背景 `#EFEFF4`，无硬边框 |
| 顶部状态栏高度 | `56px`，左右内边距 `24px` |
| 主内容区最大宽度 | `1240px`，内边距 `28px 28px 48px`（移动端 `16px 14px 88px`） |
| 间距阶梯 | `4px` / `8px` / `12px` / `16px` / `20px` / `24px` / `32px` |
| 控件高度档位 | `xs = 28px`、`sm = 32px`、`md = 36px`、`lg = 44px` |

### 4.3 字体规范（Typography）

- **正文字体栈**：`-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", sans-serif`
- **等宽数字**：`font-variant-numeric: tabular-nums`（仅用于延迟 ms、网速 MB/s、端口）
- **字号层级**：
  - 页面主标题 `H1`：`28px` / 字重 `600` / 字距 `-0.03em` / 行高 `1.2`
  - 模块标题 `H2`：`16px` / 字重 `600` / 字距 `-0.015em` / 行高 `1.3`
  - 主正文 / 控件：`14px` / 字重 `450` / 行高 `1.45`
  - 紧凑工具栏 / 表格：`13px` / 字重 `500` / 行高 `1.4`
  - 辅助说明 / 徽标：`11.5px`–`12px` / 字重 `500`

### 4.4 明确禁止清单（Strict Anti-Patterns）

- 禁止网格线（包括图表虚线网格与表格四边粗框）
- 禁止无意义的装饰线条与渐变光晕
- 禁止堆砌冗余技术读数（如未连接的冗余诊断标签、密集协议技术参数）
- 禁止默认深色/赛博朋克/霓虹风格配色
- 禁止多余解释性废话文本，一切以控件本身状态直观表达

### 4.5 Windows 与 Android 全尺寸响应式适配矩阵

| 视口断点 | 代表设备 | 导航结构 | 概览交替格列数与棋盘规则 | 列表与弹窗形态 | 安全区与触控 |
| --- | --- | --- | --- | --- | --- |
| `<= 360px` | 小屏安卓 / 高 DPI 缩放（`320×640`、`360×800`） | 底部 6 格单行短标签栏（`50px`） | `1 列 × 6 行`（白/灰交替，单格最小高 `136px`） | 节点/规则/连接全转移动端卡片；批量测速单行横向滑动；扫码浮层左对齐防溢出；弹窗底部 Sheet + 顶部 `36×4px` 拖条 | `env(safe-area-inset-*)` 四向避让；按钮高度 `>= 34–38px` |
| `361px – 519px` | 主流与大屏安卓（`390×844`、`412×915`、`430×932`、`480×960`） | 底部 6 格毛玻璃 Tab Bar | `1 列 × 6 行`（白/灰交替，单格最小高 `136px`） | 卡片流布局 + 横向惯性滚动分组栏（`scroll-snap`）+ 底部抽屉 Sheet | 状态栏浅色深字（`windowLightStatusBar=true`）+ 手势条底边距 |
| `520px – 767px` | 安卓折叠屏展开 / 7–8 寸小平板（`600×900`） | 底部 6 格毛玻璃 Tab Bar | `2 列 × 3 行`（`nth-child` 严格棋盘交替：白灰 / 灰白 / 白灰，单格最小高 `152px`） | 卡片流 + 双列设置/订阅面板 | `viewport-fit=cover` 全面屏适配 |
| `768px – 1049px` | Windows 半屏分屏 / 大平板（`768×820`、`960×900`） | 紧凑左侧栏（`184px`）+ 吸顶状态栏 | `2 列 × 3 行`（严格棋盘交替，单格最小高 `180px`） | 桌面表格视图 + 居中 Dialog | 鼠标悬停 + 快捷键 `Ctrl+S` 截屏扫码 |
| `>= 1050px` | Windows 桌面标准屏 / 2K / 4K（`1280×840`、`1920×1080`） | 标准左侧栏（`224px`，可收起至 `72px`）+ `56px` 吸顶状态栏 | `3 列 × 2 行`（白灰白 / 灰白灰，单格最小高 `204px`） | 全功能桌面数据表 + 居中 Dialog | 完整键盘快捷键与系统托盘联动 |
| 横屏矮屏（`max-height: 500px`） | 安卓手机横屏 | 底部紧凑横向图标+文字栏（`42px`） | 压缩顶栏至 `46px` 与格子最小高 `120px` | 保留充足内容滚动可视区 | 左右刘海/挖孔 `safe-area-inset-left/right` 避让 |
