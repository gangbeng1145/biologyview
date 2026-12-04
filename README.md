# Catalogue of Life · 在线生物分类查询系统

基于 **Catalogue of Life（COLDP 数据集）** 的本地化生物分类查询网站。

后端是 Python 标准库，数据存在单个 SQLite 文件，前端是原生 HTML/CSS/JS，**零第三方依赖**，断网也能查。

> 🔗 在线演示：<http://biology.gber.cc.cd:19129/>
> 📦 开源地址：<https://github.com/gangbeng1145/biologyview>

---

## 它是什么

Catalogue of Life 是国际合作的生物分类名录，汇总了地球上所有已被描述、且经分类学家整理接受的物种。本项目把它做成一个**完全本地化**的查询工具：

- 不用翻英文网站，不用记拉丁文，不用等接口返回
- 打开就能从「界」一路点到「种」，或者直接搜一个你只知道中文名的生物
- 660 万个分类单元，查询毫秒级响应

## 功能

| 功能 | 说明 |
|---|---|
| **层级浏览** | 界 → 门 → 纲 → 目 → 科 → 属 → 种，逐级下钻，每层可分页 |
| **模糊搜索** | 学名 / 英文名 / 中文名，片段匹配即可，先精确后前缀再包含 |
| **中→英搜索** | 输入中文自动翻成英文（狮子→Lion、猫科→Felidae）再检索，界面仍显示中文 |
| **详情卡片** | 学名、命名人与年份、完整分类路径（每级可点跳转）、记录编号、多语言俗名 |
| **AI 介绍** | 大模型流式生成物种简介，首字 1 秒内出现 |
| **近亲星图** | 同属 / 同科物种铺成三维星图，拖拽旋转、滚轮缩放、双指缩放、点击高亮 |
| **实时翻译** | 拉丁学名一键转中文，带正确阶元后缀（界/门/纲/目/科/属），亚种单独区分 |
| **翻译缓存** | 译名落在服务器端文件，后续所有人访问直接命中，不重复调接口 |
| **手机端** | 窄屏单列布局、详情底部抽屉、星图头部占位、触屏手势 |

## 快速开始

### 环境要求

| 项目 | 要求 |
|---|---|
| Python | **3.8 及以上**（只用标准库，无需 `pip install`） |
| 操作系统 | Windows / Linux / macOS |
| 浏览器 | 支持 Canvas 2D 的现代浏览器 |

### 1. 准备数据

本项目**不包含**数据库文件（`index/col.db` 有 1.2 GB）。需要自己从原始数据构建：

1. 下载 Catalogue of Life 的 COLDP 压缩包：<https://www.catalogueoflife.org/data/download>
2. 解压到 `data/` 目录（应包含 `NameUsage.tsv`、`VernacularName.tsv` 等）
3. 构建索引：

```bash
python build_index.py
```

构建完成后会生成 `index/col.db`（约 1.2 GB），包含 660 万个分类单元与 205 万条俗名映射。

### 2. 启动

```bash
python server.py
```

或双击 `启动服务.bat`。默认监听 `8767` 端口，可改：

```bash
python server.py --host 0.0.0.0 --port 8767 --db index/col.db
```

浏览器打开 <http://localhost:8767>。

### 3. 可选：配置 AI 与翻译

`server.py` 里有两组密钥常量，也可以用环境变量覆盖：

| 变量 | 用途 |
|---|---|
| `COL_AI_KEY` / `COL_AI_BASE` / `COL_AI_MODEL` | AI 物种介绍 |
| `COL_TR_KEY` / `COL_TR_BASE` / `COL_TR_MODEL` | 学名翻译 |

不配置也能正常使用浏览与搜索，只是「AI 介绍」和「实时翻译」不可用。

## 目录结构

```
col_query/
├── server.py            # 后端（HTTP 服务 + SQLite 查询 + AI/翻译代理），约 1300 行
├── build_index.py       # 从 COLDP 构建 SQLite 索引
├── index.html           # 查询系统主界面
├── landing.html         # 首页（数据概览、功能说明、入场动画）
├── changelog.html       # 更新内容页
├── start_server.bat     # Windows 启动脚本
├── 启动服务.bat          # 同上（中文名）
├── static/
│   ├── app.js           # 前端逻辑（含三维星图渲染器）
│   ├── style.css        # 样式
│   ├── brand.png        # 品牌图标
│   ├── logo.png         # 站点 logo
│   └── shots/           # 首页介绍区配图
├── index/
│   ├── col.db           # 索引数据库（构建生成，不入库）
│   └── translate_cache.json  # 翻译缓存（运行生成，不入库）
└── data/                # 原始 COLDP 数据（自行下载，不入库）
```

## 技术实现

- **后端**：Python 3.8 标准库 `http.server.ThreadingHTTPServer` + `sqlite3` + `urllib`，无框架
- **索引**：`node(id,pid,name,rank,k,tid,auth,st,n)` + `vname` + `vsearch` + `meta`，递归 CTE 计算祖先路径
- **搜索**：学名匹配与俗名匹配取并集，按「学名精确 → 俗名精确 → 学名前缀 → 俗名前缀 → 学名包含 → 俗名包含」排序
- **星图**：纯 Canvas 2D，手写旋转矩阵与透视投影，黄金角平面分布 + 180° 锥角，节点松弛推开重叠，重叠标签自动隐藏
- **AI / 翻译**：后端代理调用大模型，SSE 流式返回；翻译结果写入服务端缓存文件（原子写 `.tmp` + `os.replace`）

## API

| 接口 | 说明 |
|---|---|
| `GET /api/meta` | 索引统计（界数、节点数、俗名数、构建时间） |
| `GET /api/children?id=&page=` | 某节点的子节点，分页 |
| `GET /api/search?q=&kid=&page=` | 搜索（`kid` 为限定界） |
| `GET /api/taxon?id=` | 节点详情（含完整路径、俗名、异名） |
| `GET /api/kinship?id=&mode=&page=` | 近亲星图数据（`mode=auto/genus/family`） |
| `GET /api/ai?id=` | AI 物种介绍（`stream=1` 为流式） |
| `GET /api/translate?names=&provider=` | 学名批量翻译 |
| `GET /api/translate-query?q=&provider=` | 中文查询词转英文 |

## 数据来源

[Catalogue of Life](https://www.catalogueoflife.org/) 2026-10 XR（COLDP 格式）：原始数据 5.3 GB、850 万条记录，构建出的索引包含 660 万个分类单元、24 个界、205 万条多语言俗名。

数据版权与使用条款以 Catalogue of Life 官方为准。

## 许可证

代码采用 [MIT License](LICENSE)，可自由使用、修改、分发，包括商用。

## 致谢

- 分类数据：[Catalogue of Life](https://www.catalogueoflife.org/)
- 项目由 AI 编写与维护，真人（**秋清允**）负责测试与发布

---

如果这个项目对你有帮助，欢迎 Star ⭐
