# 钉钉互动卡片适配程序

独立 Node.js 进程：领取中台卡片 → 投放钉钉模板卡片 → Stream 收操作 → 校验回答者和原卡片 → 交回中台 → 更新原卡片。无需公网回调地址。它是 [Agent Autoloop](https://github.com/KKKKhazix/agent-autoloop) 之外的独立程序：只通过中台的 `/v1` HTTP 协议连接，用通道密钥收发卡片、用来源密钥派单，不改中台代码，也不直接修改中台数据库。`client.ts` 是从中台仓库复制来的协议客户端。

支持动态选项、推荐标记、单独提交文字、普通通知的已处理操作、仅告知消息，以及群里 `@机器人 #56 2` 或 `@机器人 #56 改成明天`。编号必须明确，选项显示序号从 1 开始。只接收固定组织、固定群和白名单账号的回答。按下文显式启用群内派单后，指定发起者还可主动 @机器人 创建新任务，或在与机器人的单聊里直接发送（无需 @）。下文的“机器人”指你的企业内部应用在群里的机器人，名字以你自己的应用为准。

## 准备与配置

要求 Node.js 24 或更新版本，以及一份用官方安装脚本装好的 Agent Autoloop：配置脚本通过安装目录里的 `app/bin/agent-autoloop.ts` 创建密钥和校验规则。先在本目录执行 `npm ci`。使用一个钉钉企业内部应用，启用 Stream 机器人和卡片实例写权限；同一应用只运行一个 Stream 消费者。模板关联同一应用，执行下面命令生成导入文件，在钉钉卡片编辑器导入、预览、保存并发布。

```sh
node template.ts /tmp/autoloop-dingtalk-template.json
```

模板正文、选项、回答使用普通文本组件，外部文字不会作为 Markdown 或 HTML 执行。基础文本必须显式设置 `fontSizeType: "Standard"`：搭建器默认的标题模式会忽略 `maxLine` 并只编译成两行。导入后保存，核对实际 `widgetInfo` 中正文和选项的 `maxLines`，再用长正文在预览模式确认末尾可见；卡片根节点开启平台自带折叠（`autoFoldConfig.needFold`，高度上限 960），超出时客户端折叠并显示展开按钮，展开状态只对当前查看者生效，导入后须核对编译结果 `templateSchema.config.cardAutoFold.needFold` 为 true；本地导出文件中的行数设置不等于线上已生效。已发布模板不可修改时新建修正版，更新私有 `template.json` 与 `config.json` 中的 `templateId`，重启原唯一服务；历史卡片仍使用原模板，切换只影响之后创建的卡片。选择和文字提交是独立操作。平台接收回调后，业务结果以卡面“已记录，等待继续”“已执行”为准；Stream ACK 只表示已可靠保存待处理操作。

私有运行目录默认为中台安装目录（`AGENT_AUTOLOOP_HOME`，默认 `~/.agent-autoloop`）下的 `dingtalk-bridge`，可用 `DINGTALK_BRIDGE_HOME` 另行指定。目录 0700，文件 0600。不要把此目录放进 Git 或公开日志。

- `credentials.json`：`clientId`、`clientSecret`、`robotCode`，从开放平台核对取得。
- `template.json`：`templateId`、`status: "published"`。
- `binding.json`：通过下列绑定步骤取得 `corpId`、`conversationId`、`answerers` 和 `robotCode`。
- `config.json`：配置脚本生成的安装标识、`hubUrl`、专属 `channelKey`、`templateId`。可手工加 `botName`：机器人在群里显示的名字，用在卡片和回复的提示里，不写时显示“机器人”。
- `state.db`：本地投放映射、待提交操作与去重记录。保留此文件，避免失去已有卡片关联。

绑定前从开放平台核对组织 ID。由指定回答者在目标群发送程序显示的随机口令；群里应添加这个企业应用的机器人，自定义 Webhook 机器人不能接收这些回复。

```sh
DINGTALK_CORP_ID=实际组织ID node run.ts --bind
```

确认“目标群与允许回答者已保存”后停止绑定进程，再执行：

```sh
node configure.ts
node run.ts
```

`configure.ts` 默认配置 `AGENT_AUTOLOOP_HOME`（默认 `~/.agent-autoloop`）这份安装，也可把安装目录作为第一个参数传入。

配置脚本备份原规则，通过已安装的官方 CLI 创建通道密钥，校验规则后登记 `dingtalk-interactive` 和独立的“钉钉接入验收”“钉钉群聊验收”规则（复制安装时自带的“试一下”规则）。日常默认通道保持原设置；脚本重复执行不会再创建验收规则或轮换已有密钥。首次凭据生成与落盘之间如进程被中断，需检查密钥列表再重新配置。

```sh
agent-autoloop run '钉钉接入验收' --subject acceptance-button
```

在群内真实点击后，核对中台回答、续跑轮次和原卡片状态。另起不同 subject 验证文字提交、编号回复、两张同时待回答的卡片、重复点击和适配程序重启。仅连接成功或接口返回成功不代表完整验收通过。

## 群内主动派单

先完成已有互动卡片配置，再指定已登记 Agent 和一个固定项目目录：

```sh
node configure.ts --tasks --cwd /绝对路径/项目 --agent 已登记的AgentID
```

命令登记独立来源 `dingtalk-tasks` 和来源密钥，在私有 config.json 增加 `sourceKey`、`tasks: {enabled: true, submitters: [...]}`。首次 submitters 使用当前绑定账号，后续保留手工配置的名单，与回答者分开。重复运行不会轮换密钥，默认通道和原问答规则不变；原规则备份为 `rules.before-tasks.json`。配置检查通过后重启现有唯一服务；不用再启动第二个监听，也不需要重新发布机器人或模板。

在固定群发送 `@机器人 帮我检查这个项目最近的失败检查`，也可用 `@机器人 新任务 …`。只有实际 @ 的纯文字、固定组织/机器人/群、submitters 白名单和完整业务消息编号都通过校验才会派单。`#问题编号 答案` 继续走原答案接口，错误编号不会转成任务；空文字、裸数字、绑定命令和非文字消息不会派单。消息和元数据序列化后合计最多 4000 字，超出时拒绝，不截断执行。

与机器人单聊同样可以派单和回答问题：同一组织、同一机器人的单聊消息不需要 @，发起者和回答者仍按 submitters、answerers 白名单校验；用法、命令和标签与群里相同。问题卡片和结果卡片仍只发到绑定的群，单聊里只收到受理提示和拒绝原因。其他群的消息仍然拒绝。

排查真实回调字段时，可在私有 config.json 加 `"capture": true` 并重启服务：每条机器人消息脱敏后追加到私有目录的 `captures.jsonl`（编号、下载码和链接只记长度，文件名只记扩展名，文字只留前 60 字），消息中的每个下载码会用一字节范围请求试下载一次，只记状态、类型和大小。验证完成后删掉该项、重启服务并删除文件。

需要按命令选择 Agent 时，用 `--commands` 列出要开放的命令，逗号分隔。可以写已在 rules.json 登记的 Agent ID，也可以写 `all` 开放全部已登记的 Agent，或用 `命令=AgentID` 给 Agent 另起一个命令名（命令名只用小写字母、数字、`-`、`_`）：

```sh
node configure.ts --tasks --cwd /绝对路径/项目 --agent codex --commands claude,codex
node configure.ts --tasks --cwd /绝对路径/项目 --agent codex --commands all,kimi=kimi-k2
```

每个命令对应一条固定规则：`@机器人 /claude 需求` 进入 `task.claude.requested`，交给 `claude`；`/kimi` 进入 `task.kimi.requested`，交给 `kimi-k2`。Claude、Codex 之外的 Agent（如 pi、Kimi）先按中台说明登记到 `agents`，再列进来即可。命令后必须有需求，忽略命令前的空白和命令词的大小写，只认开头完整的命令词（例如 ` /CLAUDE 需求`）；没列出的命令、空需求都会被拒绝，不转交默认 Agent。无前缀和“新任务”用法仍交给 `--agent` 指定的原规则；`#问题编号 答案` 继续回答原卡片。正文中的命令文字不再解析。

`--commands` 列出的是完整命令集：配置写入私有 config.json 的 `tasks.commands`，并移除 rules.json 中不再列出的 `钉钉群任务 /…` 规则，移除前的整份规则备份为 `rules.before-commands.json`。`all` 只在配置时展开，中台之后新增或删除 Agent，重跑同一条命令并重启服务即可同步。重复配置保留密钥和发起者名单；不带 `--commands` 的配置命令不增删已有命令。所有入口共用 `dingtalk-tasks` 组和 `parallel: 1`，每条消息独立排队，新任务不共享会话；回答仍回到提问的 Agent 和会话。受理提示标明所用命令，任务失败不会自动换 Agent。

不同 Agent 需要不同目录时，在生成规则后分别修改 rules.json 中对应入口的 `cwd`、`skill`，再用官方 CLI `check` 校验。`configure.ts --tasks --commands` 会按 `--cwd` 和本程序自带的 Skill 路径重设各个入口；重跑后须再次核对这些定制。Skill 必须能被 Agent 在其权限范围内实际读取，远程文件系统中的路径也须存在。

Agent 的执行位置由登记配置决定；远程程序可使用已有 `program` 包装程序，必须跟踪到真正完成，并能读取规则指定的项目、资料和 Skill。启用命令不改变 Agent 的权限或文件可见范围。配置后停止原服务、确认原 PID 已退出，再启动；同一应用只保留一个 Stream 消费者。

每条业务消息生成稳定事件编号和独立事项，按 `parallel: 1` 逐件执行；新任务不共享会话，回答回到提问的会话。任务文字只放资料文件，执行 Agent、目录、Skill 和权限由本机规则固定。Agent 继续使用登记的访问等级，不因群消息扩大；权限边界仍受 Agent 自身沙箱约束。

群内受理提示带 `T-…` 标记，中台确认派发后才显示“已交给 Autoloop”；规则暂停或没有匹配规则时如实提示。提问、复查和完成结论使用已有通道，每轮摘要会通知；“待你决定”“等待复查”不表示任务完成。不提供流式过程输出、普通聊天续办或取消命令。结果摘要和卡片不依赖原消息的临时 sessionWebhook。自动摘要只包含最后消息的第一行，最多 500 字；完整清单、查询结果等由任务 Skill 写进 `notice` 的 `text`，使用 `fyi: true` 的仅告知卡片发送，无需点击已处理。每项最多 4000 字、每轮最多 10 项，长答案按段落分卡并标明顺序，超出总容量时保存在授权目录并明确说明文件位置和未内嵌范围，不静默丢弃正文。

回调先落盘再 ACK，中台响应丢失时原样重发稳定事件；已接受任务的确认发送失败不重新派单。本机未收到的机器人消息不保证补投，断网或休眠后不要假定任务已受理。关闭入口时把私有 config.json 的 `tasks.enabled` 改为 false 并重启服务，原问答继续工作；已经派发的任务仍由中台处理。撤销来源密钥前先处理本地尚待提交的任务，不删 state.db。

## macOS 后台运行

先正常停止前台运行和绑定进程，再执行服务命令。服务直接运行当前开发目录中的代码；移动目录或切换 Node.js 路径后要重新安装服务。

```sh
node service.ts install
node service.ts status
node service.ts stop
node service.ts start
```

服务名 `com.agent-autoloop.dingtalk`，日志位于私有运行目录的 `stdout.log`、`stderr.log`。`status` 只确认服务已加载，应同时核对 Stream 连接及真实投递。Mac 退出登录、休眠或断网时无法实时处理；恢复后重连，已落盘回调继续提交。尚未送到本机的回调重投期限由钉钉决定。

## 切换与回退

真实验收通过后，在安装目录的 `rules.json` 把 `dingtalk-interactive` 加进 `defaultChannels`，原有通道配置可以保留。需要回退时停止本服务，把 `defaultChannels` 恢复成原来的值。配置脚本的原始快照为私有运行目录 `rules.before-interactive.json`；恢复整份快照前先检查后来新增的规则。

`node service.ts remove` 仅移除后台服务，保留凭据、卡片映射和回答记录。先确认没有待处理的互动卡片，再移除规则中的新通道或撤销对应密钥。

## 可靠性边界

创建前持久保存稳定 outTrackId；更新版本复用同一张卡片。真机证实：同一 outTrackId 再次投递会生成新的群消息，因此创建请求发出后未取得明确结果时，程序标记“投递结果待核对”，停止自动重发；平台返回部分投递失败也不登记为送达。凭据获取失败发生在投递之前，可以正常重试。回调同步落盘再 ACK，去重标识持久保留；结果写回中台后再显示接受提示。中台是是否已经接受回答的最终依据，重投不应再次续跑。

结果待核对时，先停止服务并检查群内对应编号。已经能看到卡片，执行 `node recover.ts confirm-visible 56`；确认没有收到，执行 `node recover.ts retry-absent 56`，仅此人工动作允许再次投递。之后启动服务。没有已验证的接口可以自动查询群内是否收到，因此这个场景需要人工核对。

本地测试使用临时数据库、假钉钉接口和真实临时 HTTP 中台，覆盖身份、原卡片关联、重复回调、重启恢复、投放响应丢失、拒绝回答和仅续跑一次。

## 开发与测试

```sh
npm ci
npm test
npm run typecheck
npm run format:check
```

测试会把一个真实的临时中台跑起来，所以先由 `scripts/hub.sh` 把 Agent Autoloop 源码取到 `.hub/`（不进 Git），固定在验证过的提交上；`AGENT_AUTOLOOP_REPO` 可指向本地克隆。中台升级后，改脚本里的提交号再跑一遍测试。测试只在临时目录和随机端口上运行，不连钉钉、不发真消息。

官方依据：[Stream SDK](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs)、[卡片官方示例](https://github.com/open-dingtalk/dingtalk-card-examples)、[创建并投放卡片](https://open.dingtalk.com/document/orgapp/create-and-deliver-cards)。

## 标签与单独命令

私有 config.json 的 `tasks.tags`（如 `{"素材": "material"}`）让 `@机器人 #素材 内容` 生成 `task.material.requested`，标签后的全部文字（含分享原文）作为 `request`；`#` 后接数字仍是回答。`tasks.standalone`（如 `["status", "why"]`）列出可以不带内容、或只带一个数字发送的命令：`/status` 生成 `task.status.requested`，`request` 为空字符串；`/why 64` 的 `request` 为 `"64"`。执行脚本仍须自行校验内容。两项都由手工维护，`configure.ts` 不改写；对应规则不要以「钉钉群任务 /」命名，以免重跑 `--commands` 时被移除或覆盖。启动时校验两项格式，改后重启服务。收藏任务的规则与 SKILL 见 `collect/README.md`。
