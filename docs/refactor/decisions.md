# 架构决策记录

每条写：定了什么、为什么、考虑过但没选的做法。

## D1 模块边界与依赖方向

- **定了**：模块按 AGENTS.md「模块」表划分，依赖只朝一个方向；`import type` 也算依赖。由 `tests/architecture.test.ts` 检查。
- **为什么**：原来 `bridge.ts` ↔ `api.ts` 互相引用，`attachments.ts` 为一个错误类型依赖派单解析。只靠运行时不出错的类型环同样让两个模块改不开，所以一起禁止。
- **没选**：只禁运行时环。这样类型环会悄悄长回来。

## D2 配置只有一个入口 `config.ts`

- **定了**：`loadSettings(home)` 读 config.json、binding.json、tasks.json，填默认值（`botName`、附件目录、安装目录），做全部校验。服务、`recover.ts`、`probe-dm.ts` 都用它。原来的 `Binding` 类型改名 `Config`（Bridge 需要的部分），`Settings` 在它之上加连接信息。
- **为什么**：校验原来散在 run.ts、tasks.ts、bridge.ts、autoloop.ts 四处；recover/probe-dm 合并配置时完全不校验。`Binding` 和 binding.json 同名，装的却是三份文件的合并结果。
- **没选**：把标签格式校验 `checkTags` 也挪进 config.ts。它要用到“什么算回答”“命令词格式”，这些是 tasks.ts 的知识；挪过去会形成 config ↔ tasks 的环。

## D3 中台应答的解释只在 `autoloop.ts`

- **定了**：中台卡片 `Card` 类型、`takenBy`（routed + paused）、`eventEnd`（轮次是否都已结束）放在 autoloop.ts。附件清理 `sweep` 只认 `EventEnd`（类型定义在 attachments.ts），由 run.ts 把两者接起来。
- **为什么**：AGENTS.md 要求中台耦合往 autoloop.ts 收。原来 `ENDED` 和 `finishedAt` 的解析在 attachments.ts，`routed+paused` 在 Store 里。
- **没选**：让 attachments.ts 直接调用 `eventEnd`。autoloop.ts 已经要用 attachments.ts 的 `SavedAttachment` 类型，再反过来调用就成环了。

## D4 钉钉端口 `Messenger` 定义在 `api.ts`

- **定了**：Bridge 和 Groups 需要的钉钉动作（prepare、create、update、feedback、download）是 `Messenger`；Bridge 的 `Ports` 在此基础上加中台端口（delivered、answer、event、runs）。
- **为什么**：groups.ts 只需要钉钉那半边。如果直接引用 bridge.ts 的 `Ports`，会形成 groups ↔ bridge 的环。
- **没选**：另开 `ports.ts`。那只是一个转发用的浅模块。

## D5 卡面变量由模板定义并受类型约束

- **定了**：template.ts 导出 `CardData`，由它自己的变量名表推出来。`render`、`groupCard` 和 `DingTalk.create/update` 都用这个类型。
- **为什么**：变量名原来只在 template.ts 里有一份，render 靠约定去填。改了模板忘了改 render，测试也测不出来。

## D6 “是不是回答”只判断一次（修 bug）

- **定了**：`tasks.ts` 的 `isAnswer` / `answerOf` 是唯一判断。全角 `＃` 和 `#` 一样。
- **为什么**：原来有三套判断，互相矛盾。全角 `＃56 2` 被当成派单拒绝；没配标签时 `＃词 内容` 会变成普通任务，而半角 `#词 内容` 会被拒绝。

## D7 `Rejected` / `isRefusal` 放进 `errors.ts`

- **定了**：这两个是所有模块共用的处理约定（告诉发送人不重试 / 4xx 不重试），不属于派单解析。

## 考虑过、暂不做

- **outTrackId 前缀 `autoloop-<installation>-…`**：出现在 bridge.ts、groups.ts、probe-dm.ts 三处，后缀各不相同。合成一个辅助函数收益很小，先不做。
- **把 `render` 挪到单独的视图模块**：只是搬家，复杂度不会减少。它由 `CardData` 类型约束，留在 bridge.ts。
- **通用 harness 接口**：AGENTS.md 明确不为假想的第二个 harness 提前抽象。
