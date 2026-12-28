# Journal Flow 使用手册

这是一份给第一次使用 Journal Flow 的新手准备的说明。你不需要会写代码，也不需要修改插件文件。

## Journal Flow 是做什么的？

Journal Flow 帮你在日记里记录带时间的事项，并把这些记录汇总成一条可筛选的时间轴。每条记录称为一个“时间块”。

例如：

```markdown
- 09:30:00 整理本周计划
    - [ ] 确认会议时间
    [[项目A]]
- 10:15:00 阅读资料
    记录一些想法
```

每个以 `- 时:分:秒` 开始的段落是一条时间块。它后面的文字、待办和双链都属于这条记录，直到下一条时间块开始。

## 一、首次设置

### 1. 启用插件

如果 Journal Flow 已经安装：

1. 打开 Obsidian「设置」。
2. 进入「第三方插件」或「社区插件」。
3. 确认安全模式已关闭，并在已安装插件中启用 **Journal Flow**。

如果插件还没有安装，请按你获取插件时附带的安装说明操作。安装后重新加载 Obsidian 插件，再启用 Journal Flow。

### 2. 设置 Obsidian 日记文件夹

Journal Flow 默认根据 Obsidian 自带的「日记」（Daily notes）核心插件查找日记：

1. 在「设置 → 核心插件」中启用「日记」。
2. 打开「设置 → 日记」，选择日记保存文件夹。
3. 建议使用容易辨认的日期格式，例如 `YYYY-MM-DD`，让日记文件名类似 `2026-12-04.md`。

时间轴默认扫描这个日记文件夹，并只读取 `## Memos` 标题下的时间块（包括其子标题内容）。可在 Journal Flow 设置中更改读取标题。若日记文件名中没有 `YYYY-MM-DD` 日期，时间轴可能找不到记录；带有 `date`、`created` 或 `day` 日期属性的笔记也可以识别。

Obsidian 布局准备完成后，Journal Flow 会静默检查今日日记：文件不存在时按「日记」核心插件设置的文件夹和日期格式自主创建，应用已配置的模板，但不会打开或切换笔记。插入时间卡片时也复用同一套创建逻辑：找到或创建今日日记后再打开并写入。这样不再依赖核心“日记”插件的创建接口是否成功执行模板。若同时启用 Templater，会交给 Templater 插件处理模板；否则会处理常见的 `{{date}}`、`{{time}}`、`{{title}}` 和带日期格式的模板变量。

### 3. 打开 Journal Flow 设置

在 Obsidian「设置 → 第三方插件 → Journal Flow」中可以设置：

设置页分为三个标签：

- **显示**：按「时间轴、编辑行为、布局与外观、移动端」分组，所有设置直接可见。
- **筛选抽屉**：设置抽屉默认状态，以及管理快捷筛选、置顶目标和归档。
- **导出与反馈**：设置导出文件夹和文件名模板；可通过页面中显示的邮箱或 QQ 联系作者。

## 二、记录时间块

### 用按钮或命令插入

你可以：

- 点击 Obsidian 左侧工具栏上的日历加号图标；或
- 打开命令面板，搜索并运行「插入时间卡片」。

Journal Flow 会插入当前时间，光标放在时间块正文位置。若 Obsidian 的「日记」核心插件已启用，它会优先打开或创建今日日记并写入其中；否则会尝试写入当前打开的 Markdown 笔记。插入位置可在「设置 → Journal Flow → 显示 → 编辑行为」中选择读取标题开头或读取标题末尾。标题开头和末尾找不到配置标题时不会插入。

「日记回车自动缩进」仅在「读取标题」范围内生效。开启后，回车、粘贴、快速追加和标题内插入时间块的正文按缩进规则处理；标题之外保持原格式，时间戳不缩进。关闭后不执行自动缩进。

### 手动记录

也可以自己输入时间块，格式如下：

```markdown
- 14:25:00 处理项目资料
    整理了重要信息。
    [[项目A]]
    - [ ] 把总结发给同事
```

注意：

1. 使用英文短横线 `-`，后面留一个空格。
2. 时间格式为 `HH:mm:ss`，例如 `09:05:03`。
3. 建议每个时间块之间留出清楚的换行。
4. `[[项目A]]` 是 Obsidian 双链。时间轴可用这些链接目标筛选记录。
5. 普通文字、双链和待办都可以写在时间块正文中。

## 三、打开和阅读时间轴

打开方式：

- 点击左侧工具栏上的分支图标；或
- 打开命令面板，运行「打开时间轴视图」。

时间轴会按年、月、日整理记录。顶部会显示当前记录范围和数量；具体显示最近多少天取决于插件设置。

### 常用点击和手势

- **点击时间戳**：跳转到来源日记中的对应位置。
- **长按时间戳**：打开来源笔记的编辑位置。
- **点击卡片中的双链**：打开链接对应的笔记。
- **点击待办复选框**：直接更新来源日记里的待办状态。
- **长按卡片或右键卡片**：打开编辑、引用、复制、删除等菜单。

> **注意：**勾选待办和删除时间块都会修改来源日记。删除会从来源笔记中移除整条时间块，请确认内容后再操作。

## 四、筛选、搜索和排序

### 按链接目标筛选

时间轴顶部的下拉框可以选择「全部」「无链接」或某个双链目标。

工具栏下方分为快捷筛选和置顶目标两组胶囊。置顶目标胶囊用于按链接目标筛选：

- 点击一个胶囊，显示该目标的记录。
- 再点击当前已选中的同一个胶囊，取消这个筛选并回到「全部」。
- 长按胶囊可以尝试打开对应笔记。

「无链接」用于查看没有包含双链目标的时间块。

### 搜索

点击放大镜按钮后，可以搜索链接目标。搜索区域也会显示正文中匹配该词的记录数量；点击列出的链接目标即可切换到该目标筛选。

### 快捷筛选

在 Journal Flow 设置的「筛选抽屉」标签中添加快捷筛选的名称和搜索内容，也可以用上移、下移调整顺序。快捷筛选与置顶目标使用相同的胶囊样式，分别显示在独立分组中；快捷筛选可以多选，多个条件取交集（AND），再次点击已选胶囊可取消。选中快捷筛选后，可以打开搜索框继续输入关键词，手动搜索会进一步缩小结果；关闭搜索框会清除手动关键词但保留快捷筛选。搜索内容同时匹配时间块正文和链接目标。

### 其他筛选

点击「更多操作」可以使用：

- **筛选卡片时间**：设置开始和结束日期、时间，范围精确到秒；弹窗里的「清除筛选」会清除该时间范围。
- **查看完整历史 / 查看默认范围**：在默认最近日期范围和全部历史之间切换。
- **切换为升序 / 切换为降序**：改变时间排列顺序。
- **全部展开、折叠到年/月/日**：批量调整日期标题的折叠状态。
- **重置所有筛选**：回到默认时间轴视图。

### 置顶常用目标

1. 先在顶部下拉框选中一个链接目标。
2. 点击「更多操作」→「置顶当前文件」。
3. 该目标会显示在置顶胶囊区域，之后可直接点击快速筛选。

要取消置顶，可以在相同菜单中取消置顶，或到 Journal Flow 设置页的「筛选抽屉」标签中移除。

### 归档目标

归档只会把目标从筛选下拉框中隐藏，不会删除日记或记录。

1. 在 Journal Flow 设置中启用「归档功能」。
2. 在时间轴中选中一个目标。
3. 点击「更多操作」→「归档当前文件」。
4. 如需恢复，在设置页「筛选抽屉」标签的「归档」区域中取消归档。

## 五、在笔记中嵌入小型时间轴

在 Markdown 笔记中运行「插入筛选代码」命令，或手动写入 `journal-flow` 代码块。最简单的形式是：

````markdown
```journal-flow
start: 2026-12-01 09:00:00
end: 2026-12-04 18:00:00
```
````

支持以下可选项目，每项独占一行：

| 项目 | 作用 | 示例 |
| --- | --- | --- |
| `start` | 起始日期和时间 | `start: 2026-12-01 09:00:00` |
| `end` | 结束日期和时间 | `end: 2026-12-04 18:00:00` |
| `filter` | 只显示某个链接目标；也可写 `无链接` | `filter: 项目A` |
| `sort` | 排序，支持 `asc` 或 `desc` | `sort: desc` |
| `folder` | 指定扫描的 Vault 文件夹 | `folder: Journal/Projects` |
| `exclude` | 排除一个或多个链接目标，逗号分隔 | `exclude: 私人,临时` |

日期时间格式必须是 `YYYY-MM-DD HH:mm:ss`。开始时间不能晚于结束时间。未填写的项目使用默认行为。

## 六、复制筛选链接、引用和导出

### 复制当前筛选链接

在「更多操作」中选择「复制当前链接」。复制出的 Obsidian 链接可粘贴到其他笔记；点击后会打开时间轴并应用对应筛选。

### 引用一条记录

长按或右键时间卡片，选择「引用」。插件会把该时间块以引用形式插入今日日记，并链接回来源。

### 导出当前时间轴

1. 先按需要设置筛选。
2. 点击「更多操作」→「导出当前卡片」。
3. 导出结果会保存为新的 Markdown 笔记并打开。

导出只包含当前筛选下的记录。设置页可以指定导出文件夹和文件名模板；如果文件名已存在，插件会自动添加编号，避免覆盖已有文件。

模板可用变量包括：

- `{{title}}`：导出标题
- `{{date}}`、`{{time}}`、`{{datetime}}`：导出日期或时间
- `{{year}}`、`{{month}}`、`{{day}}`：年、月、日
- `{{count}}`：记录数量
- `{{folder}}`：日记文件夹名称
- `{{filter}}`：当前筛选目标

## 七、遇到问题时

### 时间轴没有记录

1. 确认 Journal Flow 已启用。
2. 确认 Obsidian「日记」核心插件已启用，并设置了日记文件夹。
3. 确认日记文件名包含 `YYYY-MM-DD`，或笔记有 `date`、`created`、`day` 日期属性。
4. 确认记录以 `- HH:mm:ss` 开始。
5. 在时间轴工具栏点击刷新按钮。

### 代码块提示日期格式无效

检查 `start`、`end` 是否严格写为：

```text
YYYY-MM-DD HH:mm:ss
```

例如：`2026-12-04 09:30:00`。

### 看不到某个筛选目标

- 先打开时间轴并等待数据加载。
- 检查目标是否已归档；归档目标可在设置页恢复。
- 确认时间块正文里使用了双链，例如 `[[项目A]]`。

### 插入时间块失败

- 如果要写入今日日记，请启用并配置 Obsidian「日记」核心插件。
- 如果日记核心插件未启用，请先打开一个 Markdown 笔记再插入。
- 若仍失败，可在 Journal Flow 设置里确认日记文件夹设置。

## 常用名词

- **时间块**：以 `- HH:mm:ss` 开始的一条记录。
- **来源笔记**：实际保存该时间块的 Markdown 文件。
- **筛选目标**：时间块中的双链目标，例如 `[[项目A]]`。
- **置顶**：把常用筛选目标放进时间轴快捷胶囊区。
- **归档**：暂时从筛选下拉框隐藏一个目标，不会删除内容。


# Journal Flow 源码导览

这份文档面向第一次阅读 Journal Flow 源码的人，说明程序从哪里启动、主要模块如何配合，以及遇到不同功能问题时应该先看哪些文件。

普通使用者请阅读[《使用手册》](./使用手册.md)。

## 先了解三个概念

- **模块**：一个 `.js` 文件，通常负责一类工作。一个模块可以通过 `require()` 使用另一个模块。
- **入口源码**：[src/main.js](./src/main.js)：插件类和 Obsidian 插件 API 的薄封装。
- **打包文件**：[main.js](./main.js)：Obsidian 实际加载的文件，由构建命令从 `src/` 生成。通常不要直接编辑它；修改源码后重新构建即可。

源码按职责拆分，不代表每个文件都完全独立。时间轴相关模块会通过 `TimelineRenderer` 协作；主插件中的方法也保留了一些委托入口，供视图、弹窗和其他模块调用。

## 整体关系

文字树形图：

```text
Obsidian
  └─ 加载根目录 main.js（打包产物）
       └─ src/main.js（插件入口和委托方法）
            ├─ plugin-lifecycle.js：注册命令、事件、视图、代码块和设置页
            ├─ plugin-settings.js：加载、规范化、保存设置
            ├─ plugin-view-controller.js：打开时间轴和定位笔记
            └─ 其他插件功能模块

打开时间轴
  └─ timeline-view.js
       └─ timeline-renderer.js（协调器）
            ├─ timeline-renderer-lifecycle.js：挂载、卸载、监听文件变化
            ├─ timeline-data.js + timeline-parser.js：扫描笔记并解析时间块
            ├─ timeline-filter-controller.js + timeline-filter.js：控制和执行筛选
            ├─ timeline-toolbar.js：筛选栏、搜索、置顶和归档
            ├─ timeline-list-renderer.js + timeline-content.js：绘制时间轴和正文
            ├─ timeline-card-actions.js + timeline-entry-actions.js：处理卡片操作
            └─ timeline-layout.js：折叠布局交互
```

Mermaid 导图：

```mermaid
mindmap
  root((Journal Flow))
    插件加载与管理
      Obsidian 加载 main.js 打包文件
        src/main.js 插件入口与委托方法
          plugin-lifecycle.js 注册命令、事件、视图、代码块和设置页
          plugin-settings.js 加载、规范化和保存设置
          plugin-view-controller.js 打开时间轴和定位笔记
          其他插件功能模块
    时间轴
      timeline-view.js Obsidian 视图容器
        timeline-renderer.js 时间轴协调器
          timeline-renderer-lifecycle.js 挂载、卸载和监听文件变化
          timeline-data.js 扫描笔记与读取数据
            timeline-parser.js 解析时间块
          timeline-filter-controller.js 管理筛选交互
            timeline-filter.js 执行筛选
          timeline-toolbar.js 筛选栏、搜索、置顶和归档
          timeline-list-renderer.js 绘制时间轴列表
            timeline-content.js 绘制正文和空状态
          timeline-card-actions.js 和 timeline-entry-actions.js 处理卡片操作
          timeline-layout.js 管理折叠布局交互
```

### 一次时间轴刷新大致会发生什么

1. `TimelineRenderer` 收到初次打开、手动刷新或笔记变化的通知。
2. `timeline-data.js` 找到日记文件、读取缓存或文件内容，并调用 `timeline-parser.js` 解析时间块。
3. `timeline-filter.js` 根据当前目标、日期范围、快捷筛选和搜索内容筛选记录。
4. `timeline-list-renderer.js` 分批创建日期标题和时间卡片；`timeline-content.js` 负责 Markdown 内容和空状态。
5. 卡片事件由 `timeline-card-actions.js`、`timeline-entry-actions.js` 等模块处理。

## 模块索引

模块分组、用途和各源码文件的当前行数也整理成了[独立索引](./模块索引与代码行数.md)。

### 插件入口与 Obsidian 集成

| 文件 | 用途 |
| --- | --- |
| [src/main.js](./src/main.js) | 插件主类。接收 Obsidian 生命周期调用，并保留其他模块使用的插件方法入口。 |
| [src/plugin-lifecycle.js](./src/plugin-lifecycle.js) | 注册编辑器扩展、事件、命令、Ribbon 按钮、时间轴视图、代码块处理器和设置页。 |
| [src/plugin-view-controller.js](./src/plugin-view-controller.js) | 打开/激活时间轴，处理移动端操作、当前筛选目标和工作区笔记打开方式。 |
| [src/plugin-settings.js](./src/plugin-settings.js) | 读取、规范化、保存设置，并在设置重载后刷新视图。 |
| [src/plugin-filter-settings.js](./src/plugin-filter-settings.js) | 管理插件级的置顶与归档目标、排序设置，以及已打开渲染器的刷新。 |
| [src/plugin-markdown-actions.js](./src/plugin-markdown-actions.js) | 复制 Markdown/Obsidian 链接，并处理剪贴板回退方案。 |
| [src/settings.js](./src/settings.js) | 默认设置和旧版设置键清单；不负责设置页面。 |
| [src/settings-tab.js](./src/settings-tab.js) | Obsidian 设置页面的界面和各设置项交互。 |
| [src/modals.js](./src/modals.js) | 时间范围筛选、归档选择、插入筛选链接等弹窗。 |

### 时间轴视图与协调

| 文件 | 用途 |
| --- | --- |
| [src/timeline-view.js](./src/timeline-view.js) | 将时间轴注册成 Obsidian 工作区视图，并创建/销毁渲染器。 |
| [src/timeline-renderer.js](./src/timeline-renderer.js) | 时间轴协调器：保存当前渲染状态，连接扫描、筛选、工具栏和卡片绘制模块。 |
| [src/timeline-renderer-lifecycle.js](./src/timeline-renderer-lifecycle.js) | 挂载/卸载时间轴、订阅 Vault 文件变化并安排延迟刷新。 |
| [src/timeline-state.js](./src/timeline-state.js) | 最近日期范围及当前视图中的筛选和折叠状态；不跨次保存视图状态。 |
| [src/timeline-toolbar.js](./src/timeline-toolbar.js) | 创建工具栏，维护筛选下拉框、搜索结果、置顶胶囊、归档和更多操作菜单。 |
| [src/timeline-filter-controller.js](./src/timeline-filter-controller.js) | 应用外部筛选、时间筛选、排序和筛选状态变化。 |
| [src/timeline-navigation.js](./src/timeline-navigation.js) | 返回时间轴主页和重置筛选状态。 |

### 时间轴数据、筛选和显示

| 文件 | 用途 |
| --- | --- |
| [src/timeline-parser.js](./src/timeline-parser.js) | 解析 `- HH:mm:ss` 时间块、连续行和代码块中的日期时间输入。 |
| [src/timeline-data.js](./src/timeline-data.js) | 扫描日记文件、提取日期、解析成条目、使用文件缓存并汇总链接目标。 |
| [src/timeline-filter.js](./src/timeline-filter.js) | 实际筛选条目：链接目标、未完成待办和时间条件等。 |
| [src/timeline-list-renderer.js](./src/timeline-list-renderer.js) | 将筛选后的条目按年、月、日分组，分批生成时间卡片。 |
| [src/timeline-content.js](./src/timeline-content.js) | 渲染空状态和 Markdown 正文。 |
| [src/timeline-layout.js](./src/timeline-layout.js) | 折叠/展开年、月、日标题，并更新内容可见性。 |
| [src/timeline-list-updates.js](./src/timeline-list-updates.js) | 移除卡片或只刷新单张卡片，避免总是重绘整个列表。 |

### 卡片操作、笔记写入和导出

| 文件 | 用途 |
| --- | --- |
| [src/timeline-card-actions.js](./src/timeline-card-actions.js) | 时间卡片中的双链、待办复选框、时间点击、长按和右键菜单交互。 |
| [src/timeline-entry-actions.js](./src/timeline-entry-actions.js) | 编辑、复制、引用、删除条目，以及打开或跳转到来源笔记。 |
| [src/entry-actions.js](./src/entry-actions.js) | 对 Vault 文件做安全更新，并修改来源笔记中的待办状态。 |
| [src/timeline-source-updates.js](./src/timeline-source-updates.js) | 协调时间轴中的待办操作与来源文件更新，避免自身写入触发重复刷新。 |
| [src/timeline-export.js](./src/timeline-export.js) | 将当前时间轴内容导出为笔记。 |
| [src/timeline-export-format.js](./src/timeline-export-format.js) | 导出标题、时间、模板变量和 Markdown 格式化。 |
| [src/timeline-insertion.js](./src/timeline-insertion.js) | 在当前笔记或今日日记末尾插入时间块，并处理编辑器焦点。 |
| [src/timeline-protocol.js](./src/timeline-protocol.js) | 处理 `obsidian://` 筛选链接和跳转到来源时间块的链接。 |

### 其他功能和共用工具

| 文件 | 用途 |
| --- | --- |
| [src/journal-auto-indent.js](./src/journal-auto-indent.js) | 日记文件中的 Enter/换行自动缩进（包括 iOS 输入法和快速记录触发的换行）、多行粘贴缩进，以及快速记录直接追加的时间块正文缩进和末尾空行清理。 |
| [src/timeline-protection.js](./src/timeline-protection.js) | 通过 CodeMirror 扩展高亮并保护编辑器中的时间戳。 |
| [src/timeline-highlighter.js](./src/timeline-highlighter.js) | 在阅读视图中高亮行首时间戳。 |
| [src/utils.js](./src/utils.js) | 长按、链接转义、筛选链接生成和滚动定位等共享小工具。 |

### 当前不参与运行的文件

- `src/timeline-render-pipeline.js` 目前为空，且源码没有导入它。实际的刷新协调在 `timeline-renderer.js`，实际的列表绘制在 `timeline-list-renderer.js`。阅读或修改时间轴逻辑时可以先忽略这个空文件。

## 遇到问题时从哪里开始

| 想修改或排查 | 先看这些文件 |
| --- | --- |
| 时间块解析错误 | `timeline-parser.js`、`timeline-data.js` |
| 时间轴没有显示或刷新 | `timeline-renderer.js`、`timeline-renderer-lifecycle.js`、`timeline-list-renderer.js` |
| 筛选、搜索、置顶胶囊或归档 | `timeline-toolbar.js`、`timeline-filter-controller.js`、`timeline-filter.js` |
| 卡片点击、待办、编辑或删除 | `timeline-card-actions.js`、`timeline-entry-actions.js`、`timeline-source-updates.js` |
| 设置项或默认值 | `settings-tab.js`、`plugin-settings.js`、`settings.js` |
| 插入时间块或打开日记 | `timeline-insertion.js`、`plugin-view-controller.js` |
| 导出内容 | `timeline-export.js`、`timeline-export-format.js` |
| 时间戳保护或高亮 | `timeline-protection.js`、`timeline-highlighter.js` |
| 样式、颜色或间距 | 根目录 `styles.css` |

## 修改与构建

1. 修改 `src/` 中职责对应的源码文件；**不要直接修改根目录 `main.js`**，因为下一次构建会覆盖它。
2. 在插件目录运行：

   ```powershell
   npm.cmd run build
   ```

3. 构建成功后，根目录 `main.js` 会更新；Obsidian 加载的是这个打包文件。
4. `npm.cmd run watch` 可在开发时持续监听并重新打包。重新打包后，仍需在 Obsidian 中重新加载插件，才能运行新代码。

当前 `package.json` 提供 `build` 和 `watch` 脚本，没有配置自动化测试脚本。每次修改后至少运行一次构建；涉及界面行为时，再在 Obsidian 中手动检查对应功能。

## 修改时的注意事项

- `TimelineRenderer` 是模块之间的协调接口。其他渲染模块常通过 `renderer.someMethod()` 调用它的方法；改名或删除方法前，要先确认所有调用方。
- `settings.js` 保存默认值；设置界面在 `settings-tab.js`；读取和持久化逻辑在 `plugin-settings.js`，三者职责不同。
- `timeline-filter.js` 负责“哪些条目符合条件”；`timeline-filter-controller.js` 负责“用户操作后如何应用筛选”；`timeline-toolbar.js` 负责对应控件和事件。
- 一个小函数不一定需要单独新建文件。优先按职责修改已有模块，避免为了减少行数而增加过多跳转。
