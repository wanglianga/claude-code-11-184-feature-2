# 试镜评阅台（Audition Review Platform）

评委看八分钟试镜、拖动进度条对照两位演员的相近动作、回到原片按**真实看到的画面**留评语的评阅系统。
演员按角色提交/撤回试镜片；评委匿名看片、留评语、发复试邀请；评语绑定截帧与版次，后补素材不改写旧评语。

**复试房间工作流（本次交付）**：两间复试房同时报到——接待员核人、安排候场、确认入场与临时换房；
评委只能在候选人**真实入场后**，分别从「复试待办列表」和「房间入口」取得试演证据并评分，
评分依据绑定具体证据帧。一套独立的 4 Mbps / 110 ms RTT 多 Chromium 会话 E2E 核对全部准入与时延指标。

- 前端：React 18 + TypeScript + Vite（`web/`）
- 后端：Node.js + Fastify + PostgreSQL（`server/`）
- 样片：3 份可生成的 1920×1080 / 30fps / 8 分钟样片（`media-gen/`），原始媒体各 ≥ 70 MiB
- 视频编码：**VP9（fMP4-HLS）**——开源 Chromium 未内置 H.264 授权，VP9 保证任意新 Chromium 都能用 MSE 解码播放
- 验证：Playwright 端到端脚本两套——
  `e2e/verify.ts`（评阅台：新 Chromium，6 Mbps / 100 ms RTT）与
  `e2e/rooms-verify.ts`（复试房间：3 个独立 Chromium 会话，4 Mbps / 110 ms RTT）

## 功能

| 角色 | 能力 |
| --- | --- |
| 演员 | 按角色提交试镜片（同角色重复提交自动递增版次 v1/v2…）、撤回提交、查看匿名评委的评语与复试邀请 |
| 接待员 | 复试接待台：查看两房预约、**报到核人**、**安排候场**、**确认入场**（记录准入时点）、发起并**确认临时换房**、重置演示态；全程不接触试演材料与评分 |
| 评委 | 评阅大厅匿名看片/评语/邀请；**复试待办列表**（仅已入场场次）与**房间入口**（按房号看门禁）两条入口；入场后打开评分表与试演证据帧，提交绑定证据的评分 |

## 复试房间工作流（报到 · 候场 · 入场 · 评委入口）

业务规则在服务端强制，前端只是呈现：

- **两房两预约（种子固定）**：`101 松风厅` ↔ 预约 `apt-101-a`（演员沈一舟 actor1，证据来自 `sub-xiake-a1-v1`）；
  `102 竹影厅` ↔ 预约 `apt-102-b`（演员陆千寻 actor2，证据来自 `sub-xiake-a2-v1`）；
  另有 `103 梅香厅`（临时备用房）作为换房目标。
- **状态机**：`booked（仅预约）→ checked_in（报到核人）→ waiting（安排候场）→ admitted（真实入场，写 admitted_at 准入时点）`。
- **预约房号只是计划**：`appointments.room_id` 永不因换房改写；实际房间是 `current_room_id`。
  临时换房走 `room_change_requests`：接待发起（pending）→ 接待**确认**（事务内复核占用）后才改 `current_room_id`，并留确认人与时间。
- **一间房同时只许一位候选人**：服务端在入场/换房确认时做占用检查，数据库另有
  `CREATE UNIQUE INDEX uq_room_admitted_one ON appointments(current_room_id) WHERE status='admitted'` 硬约束兜底并发；
  向已被占用的房间办理入场/换房返回 `409 ROOM_OCCUPIED`。
- **准入即授权**：评委评分台数据接口 `GET /api/rooms/appointments/:id/review` 仅在 `status='admitted'` 时返回证据与媒体链接，
  否则 `409 NOT_ADMITTED`；房间入口 `GET /api/rooms/:roomId/entry` 在锁定时只返回调度信息（姓名/房号/状态），
  响应体不含任何证据或 `/media/` URL。接待员角色访问评委接口（review/scores/todos）一律 `403`，接待台接口本身不返回材料。
- **评分依据可核对**：`room_scores` 以 `(appointment_id, judge_id)` 唯一（可覆盖重提），
  `basis_evidence_id` + `basis_snapshot`（证据 id、标题、帧码时点、帧号、图片路径、提交 id）把评分绑定到评委实际看到的证据帧；
  证据帧由 `media-gen/make_room_evidence.py` 从样片按精确帧号抽取（1280×720 JPEG，帧码条仍可解码）。

页面与入口：

| 路由 | 页面 | 角色 | 关键 testid |
| --- | --- | --- | --- |
| `/reception` | 接待工作台 | reception | `appt-row`（`data-status`/`data-current-room`/`data-admitted-at`）、`rec-checkin-*`、`rec-wait-*`、`rec-admit-*`、`rec-change-*`、`change-confirm-*`、`rec-reset` |
| `/todos` | 复试评委待办列表 | judge | `todo-item`、`todo-open-<aptId>` |
| `/rooms` | 房间目录 | 登录用户 | `room-entry-link-<roomId>` |
| `/room/:roomId` | 房间入口（门禁页） | 登录用户 | `room-locked` / `room-open`、`room-lock-reason`、`room-enter-review` |
| `/room-review/:appointmentId` | 评分 + 首条证据 | judge | `room-score-form`、`evidence-image`（`data-loaded`/`data-evidence-time`）、`evidence-item`、`use-evidence-*`、`score-overall`、`score-dim-*`、`score-basis`、`room-score-submit`、`score-saved` |

关键机制：

- **帧码条**：每帧右下角烧录 26 个色块（2 位校验 + 24 位帧号），画面同时写明角色、版次、时点（`T+mm:ss.mmm`）与当前提示词。浏览器端逐帧解码，播放器同时显示"进度条读数"与"画面帧码时点"——进度条到位而画面未到位时一目了然，评语只认帧码。
- **亚秒动作**：提示词脚本含相距不足 1 秒的不同动作（04:10.000 举杯邀月 → 04:10.500 饮酒入喉 → 04:11.000 掷杯于地），拖动预览按 0.5s 一帧取图，可区分两个位置。
- **拖动预览**：进入评阅即后台预载本片全部雪碧图（2fps、160×90、10×6 拼版），拖动/悬停 250ms 内即可显示对应预览。
- **快速 seek**：VP9/fMP4-HLS 2 秒分片、GOP 对齐，缓冲窗口 4s，松手后 ≤1.6s 显示落点画面。
- **评语不可改写**：评语存截帧图片 + 帧码时点 + 提交版次；演员补交新版次或撤回后，旧评语仍指向原版次的画面与原片。

## 快速开始（本地）

前置：Node 22、Python 3.12、PostgreSQL（`postgres://ccdev:ccdev@127.0.0.1:5432/ccdev`）、ffmpeg（或 `pip install imageio-ffmpeg` 自动提供）。

```bash
# 1. 安装依赖
npm run install:all          # server / web / e2e 三处 npm install

# 2. 生成样片（3 份 8 分钟样片 + 1 份 12 秒上传测试片，CPU 约 10-40 分钟）
python3 -m venv .venv && .venv/bin/pip install -r media-gen/requirements.txt
npm run gen:samples          # 产物在 media/，含 manifest.json
npm run gen:evidence        # 抽取复试房间 6 条证据帧到 media/room-evidence/（秒级，幂等）

# 3. 构建前端并启动后端（后端同时托管前端与 /media）
npm run build
npm start                    # http://127.0.0.1:8080
```

开发模式（前后端热更新）：

```bash
npm run dev:server           # tsx watch，:8080
npm run dev:web              # vite，:5173（代理 /api、/media 到 8080）
```

## Docker（一键）

```bash
docker compose up --build
# 首次启动若 media/ 为空会自动生成样片（约 10-40 分钟），随后自动抽取复试证据帧；
# 若已在宿主机执行过 npm run gen:samples && npm run gen:evidence，media/ 目录挂载后直接复用，秒级启动。
```

服务：app（:8080）+ db（PostgreSQL 18，ccdev/ccdev）。数据保存在 `pgdata` volume，
媒体与密钥分别挂载 `./media`、`./data`。容器内同样可用 `npm run verify:rooms` 指向
`BASE_URL=http://localhost:8080`（验证脚本在宿主机/另一个容器运行，e2e 不在镜像内）。

## 测试账号

| 账号 | 密码 | 角色 |
| --- | --- | --- |
| reception1 | reception1 | 接待员·林（复试接待台：报到/候场/换房/入场） |
| actor1 | actor1 | 演员·沈一舟（样片：侠客沈青 v1、老者周翁 v1；复试 A 房 101 候选人） |
| actor2 | actor2 | 演员·陆千寻（样片：侠客沈青 v1，用于对照；复试 B 房 102 候选人） |
| judge1 | judge1 | 评委·周（房间 E2E 中从**待办列表**进入已入场的 A 房并评分） |
| judge2 | judge2 | 评委·吴（房间 E2E 中从**房间入口**进入仅预约的 B 房，被门禁拦截） |

> 仅用于本地/隔离环境演示，非生产配置。

## 验证方式

```bash
npm start                  # 先启动服务（另开终端）
npm run verify             # 评阅台 Playwright E2E，报告输出到 e2e/report/report.md
npm run verify:rooms       # 复试房间工作流 E2E，报告输出到 e2e/report/rooms-report.md
# 若服务运行在 Docker/其他地址：BASE_URL=http://127.0.0.1:8080 npm run verify:rooms
```

### 复试房间工作流验证（`npm run verify:rooms`）

脚本启动 **3 个相互独立的 Chromium 浏览器实例**（接待员 / 评委周 / 评委吴，各自独立 Cookie 会话与
独立 CDP 节流：**4 Mbps 下行 / 110 ms RTT**），开头调用接待接口把种子数据重置为
「A、B 两场均仅预约」的确定态，随后真实走 UI 完成：

1. 接待员对 **A 房 101（沈一舟）** 依次点击 报到核人 → 安排候场 → 确认入场，逐步计时（断言每步 ≤ **1.2s**），
   记录 `checked_in_at / waiting_at / admitted_at` 并核对时序；B 房 102 全程保持 `booked`（仍只有预约）。
2. A 候场期间，评委周直连评分材料接口被 `409 NOT_ADMITTED` 拒绝、待办列表无 A；A 入场后待办出现。
3. 两位评委在同一闸门释放后**同时进入**：评委周从 `/todos` 点「打开评分与证据」，
   计时到评分表单与首条证据图（`ev-a101-1`，250.500s）`onLoad` 就绪（断言均 ≤ **1.6s**）；
   评委吴从 `/rooms` 点 102 房间入口，看到 `room-locked` 门禁页，并经 API 409、DOM 扫描、CDP 媒体字节
   三重核对**拿不到 B 的候选正文**（零 `/media/` 下载、无证据路径/动作文案/媒体图）；
   同时用评委吴会话反向核对 101 门禁为开放，证明门禁随房间状态而非评委身份。
4. 评委周解码首条证据图烧录帧码（与记录 250.5s 一致），引用该证据、填四维分数与依据文本后提交；
   回读 `room_scores`，断言 `basisEvidenceId / basisSnapshot.timeSec / imageUrl` 与页面实际解码的证据图三者一致（实际评分依据）。
5. 接待会话隔离核对：无 review/scores/todos 调用、零 `/media` 字节；接待 Cookie 直连三个评委接口均 403。
6. 规则核对：B 报到+候场（≤1.2s）；B 带 `roomId=101` 强入被 `409 ROOM_OCCUPIED` 拒绝且状态不变；
   B 申请换房 102→103 后、接待确认前 `current_room_id` 仍为 102；点击「接待确认换房」后实际房变 103、
   预约房 102 保留；换去已被 A 占用的 101 被拒；B 最终在 103 入场，两房无同房双人。

断言与全部计时/快照见 `e2e/report/rooms-report.md` 与 `rooms-report.json`（失败时留存 `rooms-failure-*.png`）。

### 评阅台原有验证（`npm run verify`）

E2E 在新 Chromium 上施加 6 Mbps 下行 / 100 ms RTT（CDP `Network.emulateNetworkConditions`），完整执行：

1. 评委打开侠客沈青 v1（演员沈一舟），**近处回跳** 5 个落点（112.3–130.4s）、**远处查看** 3 个落点（24.6/431.7/250.5s）；
2. 换片对照陆千寻的 v1（250.5/118.9s 两个落点）后返回，**连续播放 5 秒**；
3. 10 个落点各停 250ms 检查预览（要求 ≥8 次出现对应预览），松手后按帧码计时（要求 ≤1.6s 显示落点画面）；
4. 在 250.5s 与 121.2s 各留一条评语后退出登录——统计此窗口内全部 `/media/` 线网响应体（要求 ≤ 36 MiB），
   未选择的第三份样片（老者周翁）必须零下载；
5. 用两条评语查回：帧图帧码 == 评语记录时点、原片定位到对应版次对应时点、角色说明可见、原片 HEAD ≥ 70 MiB；
6. 发送复试邀请；演员端验证评语/邀请均为匿名，随后上传 v2（12 秒测试片）——断言旧评语仍指向 v1 的帧图与原片（后补素材不改写旧评语），再撤回 v2，评委列表不再可见。

断言与指标（分阶段等待/响应体）见 `e2e/report/report.md` 与 `report.json`。

### 本次交付前的实际验证结果

<!-- VERIFY:RESULTS -->
2026-12-10 在本容器（2 核 CPU 配额）实际执行 `npm run verify`，**22/22 断言全部通过**
（完整数据见 `e2e/report/report.md` / `report.json`；另在脏库上复跑一次同样 22/22 通过，脚本可重复执行）：

- **预览**：10/10 个落点在 250ms 停留内出现对应预览（实测毫秒级）。
- **落画**：10/10 个落点松手后 ≤1.6s 显示落点画面（实测最大 952ms，帧码逐帧核对）。
- **流量**：留两条评语并退出的会话窗口内，媒体+预览线网响应体合计 **13.87 MiB**（上限 36 MiB，170 个媒体请求）；
  未选择的第三份样片（老者周翁）线网字节 **0**。
- **分阶段记录**：近处回跳 5 落点（最大落画 952ms，媒体 2.96 MiB）、远处查看 5 落点（最大 944ms，6.51 MiB）、
  连续播放 5s（启动 199ms、墙钟 5213ms、欠载 0 次、播放期媒体 0.84 MiB）。
- **评语查回**：两条评语的截帧帧码与记录时点一致（250.467s / 121.167s）；原片定位到对应版次对应时点；
  角色说明可见；原片 HEAD 均 >70MiB。
- **业务流**：演员端评语/邀请均为匿名；补交新版次后旧评语仍指向 v1 的帧图与原片；撤回后评委列表不可见。
- **样片**：3 份 1920×1080/30fps/480s，原始媒体各 101.31 / 101.17 / 101.10 MiB（≥70MiB）；
  提示词脚本含相距 0.5s 的不同动作（04:10.000 举杯邀月 / 04:10.500 饮酒入喉 / 04:11.000 掷杯于地）。

另实际执行过：生产构建（`npm run build`）后 `node server/dist/index.js` 启动并冒烟通过
（SPA 路由、HLS 播放清单、雪碧图、上传转码、撤回接口均 200/正常）。
Dockerfile/Compose 已提供但未在本容器内构建运行（本容器无 docker 命令）。
<!-- /VERIFY:RESULTS -->

### 复试房间工作流本次实际验证结果

<!-- VERIFY:ROOMS-RESULTS -->
2026-12-10 在本容器实际执行 `npm run verify:rooms`（先 `npm run build` 生产构建并以 `node server/dist/index.js`
启动；Playwright 1.49.1 + 缓存的新 Chromium 131；接待/评委周/评委吴各启动**独立浏览器实例**，
每个会话经 CDP 施加 **4 Mbps 下行 / 110 ms RTT**），**36/36 断言全部通过、进程退出码 0**
（完整数据见 `e2e/report/rooms-report.md` / `rooms-report.json`；脚本开头调用 `/api/rooms/demo/reset`
把房间域恢复为两房仅预约，已在同一持久库上重复执行通过）：

- **头条时延（本题阈值）**：评委周从 `/todos` 点击「打开评分与证据」起，**评分表单 321ms**、
  **首条试演证据 `ev-a101-1`（`e1-250.5.jpg`，56,391 线网字节 / resource transferSize 56,405、资源耗时 256ms）
  就绪 492ms**，均远优于 1.6s；评委吴从 `/rooms` 点入 102 房间入口，锁定面板 306ms 出现。
  两位评委由同一道闸门释放、同时从待办列表与房间入口进入。
- **接待 1.2s**：A 房 报到核人 353ms / 安排候场 320ms / 确认入场 406ms；B 房 376 / 332 / 355ms
  （6 次办理最大 406ms，阈值 1200ms，同样在 4Mbps/110ms 节流会话内计时）。
- **两房状态与准入时点**：S0 两场均 `booked`（A@101、B@102）；头条并发前 S1 为
  **A=`admitted`@101（`checked_in ≤ waiting ≤ admitted` 三时点齐全）、B 仍 `booked`@102**；
  换房确认后 S2：A admitted@101、B waiting@103（预约房 102 保留）；最终 S3：A admitted@101、
  B admitted@103，入场房间集合 `{room-101, room-103}` 无同房双人。
- **准入即授权**：A 尚在候场时评委周直连 `/review` 得 `409 NOT_ADMITTED` 且待办无 A；
  A 入场后待办出现。评委吴对仅预约的 B：`/review` 409、`/api/rooms/room-102/entry` 门禁
  `materialsAvailable:false` 且响应不含 `/media/`、DOM 无证据路径/动作文案/媒体图、
  该会话 `/media/` **0 字节 0 请求**；同一评委吴看 101 入口则 `materialsAvailable:true` 并给出
  `/room-review/apt-101-a`——门禁随房间真实状态而非评委身份。
- **首份证据与实际评分依据**：页面证据图（1280×720 抽取 JPEG）经独立帧码解码器读出 **250.500s**，
  与记录时点 250.5s 一致；评委周引用该证据提交总评 9（身段 9 / 节奏 8 / 眼神 9 / 契合 8），
  回读 `room_scores` 的 `basisEvidenceId=ev-a101-1`、`basisSnapshot.timeSec=250.5`、
  `imageUrl=/media/room-evidence/apt-101-a/e1-250.5.jpg`，与页面实际解码的证据图完全一致。
- **接待资料隔离**：接待浏览器会话内无 review/scores/todos 调用、`/media/` 字节 0；
  用接待 Cookie 在 Node 侧直连三个评委接口均 **403**。
- **一房一人 / 换房确认**：B 带 `roomId=room-101` 强入（A 已入场）得 `409 ROOM_OCCUPIED` 且两房状态不变；
  B 发起 102→103 换房后、接待确认前 `current_room_id` 仍为 102（pending）；点击「接待确认换房」后
  实际房变 103、预约房 102 不变并记录确认时间；再申请换去被 A 占用的 101 得 409；B 最终在 103 入场成功。
- **回归**：同日在扩展后的同一服务上复跑原有 `npm run verify`（评阅台 6Mbps/100ms 套件），
  **22/22 断言通过、退出码 0**：10/10 落点预览与落画（最大落画 1078ms ≤1.6s）、
  会话媒体 13.57 MiB（上限 36）、未选第三份样片零下载、两条评语帧码与记录一致、
  v2 上传转码/旧评语不改写/撤回不可见、3 份样片规格 101.31/101.17/101.10 MiB 均保持通过。
<!-- /VERIFY:ROOMS-RESULTS -->

## 目录结构

```
server/    Fastify 后端：认证(cookie+HMAC)、提交/撤回、评语(截帧绑定)、邀请、媒体管线(ffmpeg→VP9/fMP4-HLS+雪碧)
           rooms-routes.ts + seed.ts 房间域：房间/预约/证据/换房/评分、角色门禁、一房一人约束
web/       React+Vite 前端：评阅台（播放器/拖动预览/帧码）、演员台、评语详情
           pages/ReceptionPage.tsx（接待台）、JudgeTodosPage.tsx（待办）、RoomEntryPage.tsx（房间入口）、RoomReviewPage.tsx（评分+证据）
media-gen/ 样片生成器（Python+numpy/PIL→ffmpeg libvpx-vp9 CBR），prompts.json 为提示词脚本；
           make_room_evidence.py 抽取复试证据帧
e2e/       Playwright 验证脚本：verify.ts（6Mbps/100ms 评阅台）、rooms-verify.ts（4Mbps/110ms 房间工作流，3 独立会话）
media/     生成的媒体（originals/hls/sprites/frames/incoming/room-evidence + manifest.json）
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 8080 | 服务端口 |
| `DATABASE_URL` | `postgres://ccdev:ccdev@127.0.0.1:5432/ccdev` | PostgreSQL 连接 |
| `MEDIA_ROOT` | `../media`（相对 server/） | 媒体根目录 |
| `WEB_DIST` | `../web/dist` | 前端构建产物 |
| `DATA_DIR` | `../data` | 密钥等运行数据 |
| `APP_SECRET` | 自动生成并持久化 | 会话签名密钥 |
| `FFMPEG_BIN` | 自动探测 | ffmpeg 路径 |
| `FONT_PATH` | `/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc` | 样片文字字体（需中文字体） |
