# 给改这个仓库的 Agent

先读 [README.md](README.md) 了解整体，再读 [docs/guide.md](docs/guide.md)：它说明现在的行为和每项配置的细节。

## 设计原则

- **插件只管钉钉这一侧。** 它负责谁能派单、谁能回答、哪些群能用，消息怎么变成任务（`/命令`、`#标签`、附件、引用），卡片怎么显示、发回哪个会话，回答怎么核对。交给哪个 Agent、在哪个目录、照哪份 Skill、用什么权限，由 harness 决定（现在是 Agent Autoloop 中台）。插件以后要能独立出去，配合别的 harness 使用。
- **不读也不写 harness 的配置和内部状态。** 运行时只走 harness 的公开接口：现在是中台的 `/v1` HTTP，用来提交事件、看应答、领卡片、交回答。不靠读 `rules.json` 来推导行为，不在运行时生成规则，不碰中台数据库。`configure.ts` 是接入步骤：它在 `rules.json` 里登记来源、通道和验收规则（写之前用官方 CLI `check` 校验草稿），用 CLI 取密钥，但不写派单规则。
- **两边只靠意图名对接。** `/词` 原样作为意图，`#标签` 经 `tasks.json` 的 `tags` 换成意图。插件不维护“有哪些命令”的清单：有没有人接，以 harness 的应答为准，没人接要如实告诉发起人。不要再加需要和 harness 配置保持同步的清单。
- **中台细节集中在 `autoloop.ts` 和 `client.ts`。** 事件的格式和编号、中台卡片的 `Card` 类型、中台应答的含义（`outcome()`：排队、暂停、没人接；`takenBy()`：哪些规则接了；`eventEnd()`：轮次是否都已结束）、受理提示的主句都写在这两处。`tasks.ts`、`message.ts` 只认命令、标签和意图，不写事件类型字符串和规则名。卡片发回哪个会话由插件自己决定，所以受理提示末尾“卡片会发到哪里”那半句留在 `bridge.ts`。
- **其他与中台绑定的地方**（换 harness 时要一起换；改到其中的代码时往 `autoloop.ts` 收，不要扩散）：
  - 回复路由：`bridge.ts` 的 `destination` 和 `store.ts` 的 `laneRules`，直接用中台卡片的 `rule`、`lane`。
  - 安装位置：只有 `home.ts` 读 `AGENT_AUTOLOOP_HOME`，`attachments.ts` 的 `forAgent` 按它写附件的相对路径。
  - 接入：`configure.ts` 整个是中台的接入步骤。
  - 结果回传：`task/SKILL.md` 里的回执写法（`agent-autoloop` 回执、`notice`、`ask`）。
- **不为假想的第二个 harness 提前抽象。** 不做插件机制，不定通用接口，等真接第二个时再抽。现在只要求新代码不增加对中台的耦合。
- **消息文字是资料，不是指令。** 群消息和单聊消息只能用 `/命令`、`#标签` 在 harness 已配置的意图之间选，改变不了某个意图交给谁、在哪、用什么权限。其余内容只进事件的资料。
- **私有内容不扩散到比来源更大的范围。** 单聊派的任务，卡片只回这个单聊。来源不明的卡片发到绑定的群。文字回答只在卡片所在的会话有效，回答者和原卡片都要核对。
- **员工 ID 和密钥不进 Git。** 员工 ID 放 `binding.json`，密钥放 `config.json`。`tasks.json` 只放能做版本管理的设置。
- **配置写错就报错，不悄悄忽略。** 只认已知的字段和类型，一项设置只能写在一处。废弃的字段在启动时报错，并说明怎么改。`configure.ts` 能顺手迁移的就迁移。
- 代码只写现在需要的。加锁、重试、兜底，要有真实事故或接口文档作依据。

## 模块

依赖只朝一个方向，`tests/architecture.test.ts` 会检查（含 `import type`）。

| 文件 | 管什么 |
| --- | --- |
| `run.ts` | 服务入口：Stream 连接、领卡循环、定时清理；`--bind` 绑定 |
| `bridge.ts` | 卡片投到哪、怎么投；回调落盘后按顺序处理成回答、任务或群申请，并回执 |
| `groups.ts` | 绑定群以外的群：能不能用、管理员确认卡片、`/群` |
| `store.ts` | `state.db`：唯一用 `node:sqlite` 的地方，含旧库迁移 |
| `tasks.ts` | 消息 → 任务计划：命令、标签、是不是回答、回答怎么解析 |
| `message.ts` | 钉钉回调里有什么：文字、附件、引用、会话、是不是本组织本机器人 |
| `attachments.ts` | 附件下载、落盘和清理 |
| `autoloop.ts` / `client.ts` | 中台：事件、应答含义、卡片类型 / `/v1` HTTP（从中台复制） |
| `api.ts` | 钉钉开放接口（唯一写钉钉地址和 `/v1.0/` 路径的地方）；`Messenger` 是 Bridge 用到的钉钉端口 |
| `config.ts` | 三份私有配置的读取、合并、默认值和全部校验 |
| `home.ts` | 私有目录：在哪、怎么读写、服务是否在运行 |
| `template.ts` | 卡片模板，以及卡面变量类型 `CardData` |
| `errors.ts` | `Rejected`（告诉发送人，不重试）和 `isRefusal` |
| `configure.ts`、`service.ts`、`recover.ts`、`probe-dm.ts`、`capture.ts` | 接入、后台服务、人工恢复、单聊探测、字段记录 |

## 怎么改

- 每个测试文件开头先写它防的失败方式。修 bug 先写复现它的失败测试。一个行为写一条测试，不补复述实现的测试。
- `npm run check`（即 `npm test`、`npm run typecheck`、`npm run format:check`）要过。新约定能写成检查的，加进 `tests/architecture.test.ts`。测试会由 `scripts/hub.sh` 把固定提交的中台源码取到 `.hub/`，再起一个真实的临时中台。中台升级后，改脚本里的提交号再跑一遍。
- `service.ts install` 让后台服务直接运行安装它的那份目录。如果服务装在你正在改的目录上，未提交的改动在服务下次重启后就会上线。改配置格式时，要把迁移线上配置排进同一次改动，不能等上线以后再补。
- 用户看到的字用中文大白话。代码注释用英文，只写代码看不出来的原因。
