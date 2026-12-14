# Voice Pilot 全双工实时语音

Voice Pilot 把口述内容交给当前会话的编程 Agent，再把 Agent 的回复读给你听。豆包负责语音识别和合成。配置火山引擎 API 访问密钥后，火山方舟还会润色口述内容、判断你是否说完，并识别审批、停止任务和临时调整语气的要求。聊天里保留完整的回复、代码、表格和 Diff。

## 开始一次对话

1. 在 **设置 → Voice Pilot** 填写火山引擎语音应用的 AppID 和 Access Token。选择音色和播报语气，点 **测试** 试听“你好，豆包实时语音已就绪。”，满意后点 **保存**。需要语音审批或口语润色时，再填写[可选的 API 访问密钥](#凭证与音色)。
2. 在聊天输入框旁点耳机按钮，首次使用时允许浏览器访问麦克风。底部的毛玻璃语音胶囊悬浮在聊天内容上方。两侧空白处仍可点击、选字和滚动，聊天列表或审批、Todo 托盘会在底部留出胶囊所需的空间。
3. 开口后可以看到逐字更新的草稿。**取消** 和 **发送** 在口述和停顿时一直可见。启用方舟后，话没说完时会保留草稿，下一口气接着写。说完完整请求后，系统会静默提交，成功发出或入队时响一声短音。
4. 想马上送出就点 **发送**。即使还在说话，也会等当前分句定稿后立即处理，保留最后几个字。想重说就点 **取消**，这会丢弃当前草稿和同一口气后续的识别结果。暂停时也能取消。已发给 Agent 的消息无法用这个按钮撤回。
5. 等待 Agent 时，声波面板展开。开始输出正文、开始播报、向上滚动阅读或出现审批、Todo 卡片时，面板收成单行。可以点箭头调整大小。待处理卡片显示时，面板保持收起，方便直接操作卡片。
6. 播报中可以开口打断。点声波区域暂停收音并清空播放，再点一次继续。**结束语音** 会释放麦克风，Agent 仍会继续执行。要中止任务，请点聊天中的 **停止响应** 或使用口头指令。

启用方舟后，工具审批可以说“允许”“始终允许”或“拒绝”，编号选项可以说“选第二项”，多道题按提示逐题回答。Agent 执行中可以说“停一下”。如果只想改变这次回复的语气，可以说“读一下 README，用俏皮的语气总结”。中途的审批提示仍用日常语气，最终回复按要求播报一次，下轮恢复原设置。

## 边听边看其他会话

- 点 **浮窗** 返回会话列表，或直接从侧栏切到其他会话。浏览聊天、操作终端、查看模拟器预览或打开设置时，语音继续绑定原会话。浮窗标题标明指令会发往哪里。从列表重新进入原会话可以直接打字、看代码和 Diff。
- 拖动页面内浮窗的声波或标题，松手后浮窗会吸附到屏幕边缘。浏览器记住停靠侧和相对高度。点声波或标题回到原会话的语音面板，右侧按钮可以就地暂停、继续、重试或结束语音。
- 支持 [Document Picture-in-Picture](https://developer.chrome.com/docs/web-platform/document-picture-in-picture) 的桌面浏览器在点 **浮窗** 时优先打开置顶小窗。小窗显示会话、Agent 状态和最近两行草稿，也能直接点 **取消** 或 **发送**。关闭小窗会回到原会话并保留通话。浏览器不支持或拦截小窗时，页面内浮窗仍可用。
- `AppShell` 只维护一路语音。切换页面时，`activeSessionId` 仍指向原会话，麦克风、播放上下文和 WebSocket 继续复用。要换到另一个会话说话，先结束当前语音。切换开发机、删除或终止原会话、页面触发 `pagehide` 时，系统会释放语音资源。

## 凭证与音色

同一台 Relay 的客户端共享语音设置。可以在设置页保存，也可以通过 [Relay 环境变量](../apps/relay/README.md#voice-pilot) 提供默认值。

| 环境变量                  | 默认值                       | 用途                                                |
| ------------------------- | ---------------------------- | --------------------------------------------------- |
| `VOLCENGINE_APP_ID`       | 未设置                       | 火山引擎语音应用的 AppID                            |
| `VOLCENGINE_ACCESS_TOKEN` | 未设置                       | 语音识别与语音合成共用的访问令牌                    |
| `VOLCENGINE_OPENAPI_AK`   | 未设置                       | 复刻音色同步和方舟临时令牌签发所用的 AccessKey ID   |
| `VOLCENGINE_OPENAPI_SK`   | 未设置                       | 与 AccessKey ID 配对的 SecretAccessKey              |
| `VOLCENGINE_SPEAKER`      | `zh_female_vv_uranus_bigtts` | 官方音色或复刻音色 ID                               |
| `VOLCENGINE_RESOURCE_ID`  | `volc.seedasr.sauc.duration` | 流式语音识别资源，握手返回 `403` 时自动尝试其他资源 |

内置音色有 VV、小荷、云舟和小天。也可以手动输入复刻音色 ID。展开 **同步我的复刻音色（可选）** 填写两项 API 访问密钥后，Relay 会用同一对密钥签名调用两个接口。

- **刷新音色** 通过 `ListMegaTTSTrainStatus` 查询当前 AppID 下可用的复刻音色，列在 **我的音色** 中。刷新失败时，仍可选官方音色或手动填写 ID。
- 开始通话时，Relay 通过 `GetApiKey` 为 `doubao-seed-2-1-lite-260915` 申请临时令牌。令牌只缓存在内存中，无需另外填写方舟 API Key。音色同步和方舟调用各自需要对应的云端权限。

**播报语气** 默认为自然原声。官方音色自动匹配性别，复刻音色默认为女声，可在设置里切换成男声。

| 音色 | 自然     | 温柔     | 俏皮     | 严肃     |
| ---- | -------- | -------- | -------- | -------- |
| 女声 | 自然原声 | 温柔甜美 | 俏皮撒娇 | 知性严肃 |
| 男声 | 自然原声 | 温和儒雅 | 幽默讨喜 | 冷峻威严 |

**测试** 使用尚未保存的选项合成一段试听音频。试听和保存都不用挂断通话。保存后的日常语气和复刻音色性别从下一次播报起生效。当前连接仍沿用启动时的音色 ID 和凭证，切换这两项后，重新开启语音即可使用新配置。

设置页保存的值优先于环境变量。语音凭证和 API 访问密钥可以分别清空，清空后恢复环境变量提供的默认值。浏览器能看到 AppID 和 AccessKey ID，只能查询 Access Token 和 SecretAccessKey 是否已配置。Relay 将手动保存的设置写入 `$DATA_DIR/voice-config.json`（`0600`），不会把环境变量中的密钥写入文件。读取旧配置时，原有的 `jupiter` 预设会映射到对应的 `uranus` 音色，已停用的 `auto` 语气会转成 `natural`。复刻音色 ID 保持不变。

## 一条会话中的数据流

浏览器和 Relay 之间共用一条双向 WebSocket。二进制帧传单声道 `pcm_s16le` 音频，上行为 16 kHz，下行为 24 kHz。JSON 文本帧传递控制指令、草稿、会话状态和处理结果。识别、口语整编、语音合成分别调用独立的服务。

### 浏览器音频

- 点耳机按钮时，浏览器在同一次操作中申请屏幕常亮、准备播放上下文并请求麦克风权限。无法申请常亮时仍可通话。支持音频会话 API 的设备在通话期间保持 `play-and-record`，各轮之间复用麦克风。
- 采集端请求单声道、回声消除、降噪和自动增益控制。浏览器优先用 AudioWorklet 处理音频，受限时回退到 ScriptProcessor。必要时先重采样到 16 kHz，再按 20 ms 分帧。每帧包含 320 个 16 位小端样本，共 640 字节。
- `PcmStreamPlayer` 按播放时钟排队播放 24 kHz 音频。播报共用一个 `GainNode`，默认增益为 `0.32`（约 `-10 dB`），缓解手机通话声道最低一档仍然过响的问题。声波取自衰减前的样本。播报期间继续收音，收到 `user_speech_started` 时立即清空已排队的音频。
- 只有 `submitChatInput` 成功提交或入队后，浏览器才会播放约 82 ms 的 `D5 → A5` 确认短音。短音直接输出到已运行的播放上下文，不经过语音增益节点，也不改变声波和播报状态。听到短音表示指令已经提交或入队，任务进度以聊天记录为准。
- 暂停会禁用麦克风轨道、停止上传并清空播放。继续时复用原设备。暂停期间若识别连接因空闲断开，Relay 会在恢复时重连并再次发送 `ready`。

### 系统媒体控制与回到前台

- **Android Chrome** 在开启语音时循环播放一段本地生成、音量极低的 WAV，通过 [Media Session](https://developer.chrome.com/blog/media-session) 提供通知栏、锁屏和耳机上的播放、暂停、停止及设备支持的挂断操作。循环音频不含麦克风录音。结束语音时释放音频和媒体控制。锁屏可能显示会话标题。
- **iOS 与 iPadOS** 不播放额外的循环音频。页面重新可见或获得焦点时，若没有手动暂停，浏览器会尝试恢复被挂起或[中断的音频上下文](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state)。约 400 ms 后麦克风轨道仍静音或已结束时，系统会尝试替换麦克风输入，保留原 WebSocket。若浏览器拦截自动恢复，请按提示点 **重试**。
- 系统音频焦点、浏览器权限和省电策略会影响后台运行。页面被冻结或回收后，无法保证持续收音和播报。临时离开且不希望上传声音时，请主动暂停。

### Relay 和编程 Agent

**连接与识别**

浏览器先连接 `/voice/realtime`。仅当首次握手在 `open` 前失败时，才尝试一次兼容路径 `/voice/asr`。两条路径与 `/client` 共用客户端令牌和 Origin 检查。反向代理需转发 WebSocket Upgrade，详见[安装模板](../scripts/lib/install-relay-render.sh)。

Relay 将约 100 ms 的麦克风音频合为一包，发往豆包流式语音识别 SAUC 的 `/api/v3/sauc/bigmodel_async`。首包指定 `codec=raw`、`enable_nonstream=true`、`result_type=full`。握手使用默认资源时，遇到 `403` 会依次尝试 `volc.seedasr.sauc.concurrent`、`volc.bigasr.sauc.duration` 和 `volc.bigasr.sauc.concurrent`，并在内存中记住可用资源。浏览器收到 `ready` 表示识别服务已就绪，方舟和语音合成的可用性需分别验证。

第一遍识别结果实时更新草稿，第二遍负责分句定稿。每帧可能包含多个 `utterances`，Relay 只提交新定稿的分句，并把剩余部分合为临时草稿。若第二遍将某个分句撤回为空，当前分句的临时文字随之清空，前面已定稿的内容仍保留。

**停顿、发送与取消**

识别端的停顿窗口为 800 ms。配置了 API 访问密钥时，Relay 关闭识别端的 `enable_ddc`，保留原话供方舟结合上下文判断。分句定稿后通常再等 550 ms。若 Agent 正在执行任务或等待审批，且累计文本不超过 12 个字符，等待时间缩短到 200 ms。再次开口会取消计时或正在进行的整编请求，将下一段话与草稿合并。

点 **发送** 会发送 `flush_pending`，跳过额外等待，要求本轮立即处理。若当前分句还未定稿，Relay 会等到终帧到达再处理。点 **取消** 会发送 `discard_pending`，取消计时和正在进行的整编，清空累计草稿，并忽略同一分句余下的识别帧，下一句照常接收。

**方舟如何处理口述**

Relay 将累计原话放在 `<transcript>` 中，向 `doubao-seed-2-1-lite-260915` 发起一次独立的 JSON 请求。浏览器通过 `session_context` 同步 Agent 是否忙碌（`agentBusy`）、当前待确认事项（`pendingApproval`）、是否正在播报（`ttsPlaying`）和最近一条完整回复（`lastAssistantText`）。回复不超过 800 个 Unicode 码点时完整保留，超过时保留首尾各 400 个码点，中间用省略号分隔。Relay 将这些信息和是否手动发送（`forceDispatch`）一起放入 `<context>`。

| 方舟返回的动作     | 后续处理                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatch`         | 清理口吃、填充音、改口时放弃的片段和混入的导航提示，结合上下文修正明显的同音误识。保留原始诉求、背景和代码标识符，按普通聊天消息提交或入队。 |
| `incomplete`       | 话还没说完，保留草稿等下一句。手动发送时跳过这项等待。                                                                                       |
| `ignore`           | 丢弃环境音、无意义的声音或明确作废的内容，不提交给 Agent。                                                                                   |
| `resolve_approval` | 根据当前审批、计划或编号选项作答。审批内容已经变化时，旧回答不会应用到新卡片。                                                               |
| `abort_agent`      | 向仍在执行任务的原会话发送 `session_worker_abort`。                                                                                          |

未配置完整的 API 访问密钥时，Relay 开启识别端的 `enable_ddc`，普通分句定稿后等 1200 ms 合并后续口述，再直接转交识别原文。方舟请求超时（4 秒）、调用失败或返回格式无效时，也会回退到原文。空白和纯标点不会发出。回退时没有方舟的语义判停、口头审批、中止任务或语气识别，请用屏幕上的相应控件。

**回复播报与打断**

Agent 完成回复后，浏览器略去长代码块、链接地址和部分排版符号，通过 `agent_event` 把播报文本交给 Relay。超过 3600 个字符的回复只取首尾两段播报，聊天里的原文保持完整。审批提示、进度和 `speak_text` 提醒也通过豆包双向流式语音合成 2.0 的 `/api/v3/tts/bidirection` 播放。官方 `uranus` 音色使用 `seed-tts-2.0`，复刻音色使用 `seed-icl-2.0`。

自然原声不加语气指令。其他三档按音色性别选择 `context_texts`，将它写入 `additions` 的 JSON 字符串。复刻音色还会分别调整语速，温柔、俏皮、严肃对应的 `speech_rate` 为 `-8`、`-6`、`6`。若方舟识别到本轮明确指定的 `tone`，Relay 只在播报本轮最终回复（`agent_event` 的 `result`）时使用一次。审批、进度和系统提醒不会提前消耗它。新请求没有指定语气时，上轮未使用的要求随之清除。

播报中且没有待发草稿时，Relay 按去掉标点、符号和空白后的字数判断何时打断。只有一个字的中间结果不会打断播报，第二遍将它撤回为空时也会继续播放。若单字定稿，Relay 立即交给方舟判断，判为 `ignore` 时继续播报，其余动作才触发打断。达到两个字时立即打断。没有方舟时，含文字或数字的单字定稿会按原文处理。

**隐私边界**

麦克风采集的声音会先经 Relay 传到火山引擎，旁人的说话声也可能在过滤前上传。启用方舟时，原始转写和上述上下文也会发给方舟。合成服务会收到审批提示和精简后的回复。请使用可信的 Relay，公网部署启用 HTTPS/WSS，配置 `RELAY_CLIENT_TOKEN` 和 `ALLOWED_ORIGINS`。在 `ALLOWED_ORIGINS` 中填写允许访问的网页来源，用逗号分隔，值应与浏览器发送的 Origin 完全一致。配置后，缺失或不匹配的 Origin 会被拒绝。

**启用数据目录时，Relay 默认保存未暂停时的麦克风原声。** 命令行启动时，未设置 `DATA_DIR` 会使用 `~/.dev-anywhere/relay-data`。若不希望落盘，请在启动 Relay 时显式设置 `DATA_DIR=""`。这会一并关闭 Relay 其他状态的持久化，设置页保存的语音配置也只在内存中生效。已有文件不会自动删除。

| 文件                                       | 记录内容与保留方式                                                                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$DATA_DIR/voice-turns.ndjson`             | 文件权限 `0600`。记录分句原文、累计草稿和最终动作。录音可用时，`wavFile` 给出相对路径。达到 2 MiB 后在下次写入时轮转，保留一份 `.1` 旧日志。                      |
| `$DATA_DIR/voice-captures/*.wav`           | 未暂停时客户端上传的 16 kHz 单声道 PCM 录音，不含合成服务返回的播放音轨。每次分句定稿和关闭连接时更新 WAV 头中的音频长度。                                        |
| `$DATA_DIR/voice-captures/*.frames.ndjson` | 与录音文件名相同、扩展名不同的时间线。首行记录会话标识、标题、`dialogId`、开始时间和录音路径。后续按 `offsetMs` 记录含 `result` 的原始识别帧和 `copilot_action`。 |

`$DATA_DIR/voice-captures/` 目录权限为 `0700`，两类文件均为 `0600`。每次开始新录音时，Relay 按修改时间从旧到新成对清理文件，最多保留最近 30 组，总大小不超过 64 MiB。清理时会跳过正在写入的录音，两次清理之间也可能暂时超出限额。磁盘写入失败不会中断语音。

**取消** 只丢弃待发草稿，无法撤回已经上传或保存的声音。分享日志前请移除会话标题、原话、审批内容和路径中的敏感信息。录音可能包含旁人的声音，请先确认可以分享。

## 验收与排障

建议在独立测试会话里检查以下行为。

1. 先点 **测试** 确认音色，再从聊天输入框旁的耳机按钮开启语音。口述一句话，在说完前点 **取消**，确认该句不会重新出现。再试一次，中途点 **发送**，检查聊天记录里只出现一条完整消息。
2. 启用方舟后，分两次说完一个请求，检查两段内容是否合并。指定本轮语气，中途用语音回答审批，确认最终回复使用指定语气，下一轮恢复日常语气。
3. 播报中开口补充，检查旧音频是否停止。切到另一个会话，确认浮窗或置顶小窗仍绑定原会话。检查暂停、恢复、切回前台和结束语音后麦克风的状态。

在仓库根目录可运行以下定向测试。Relay 集成测试使用本地模拟服务，无需云端密钥。

```sh
pnpm --filter @dev-anywhere/shared build
pnpm --filter @dev-anywhere/shared test src/schemas/__tests__/voice.test.ts src/schemas/__tests__/voice-stream.test.ts
pnpm --filter @dev-anywhere/relay test src/voice/ src/__tests__/integration/voice-ws-auth.test.ts
pnpm --filter @dev-anywhere/web exec vitest run src/components/chat/voice-pilot-controller.test.tsx src/voice/pcm-stream-player.test.ts
bash scripts/deploy/install-relay-render.test.sh
```

移动端测试需要已就绪的 Android 模拟器，在仓库根目录执行 `pnpm test:mobile -- e2e/mobile/voice-pilot.spec.ts`。

桌面布局测试使用浏览器的 AudioWorklet 和合成音源。启动独立的 Web 开发服务，将 `WEB_URL` 设为它的地址。以下两段命令均从仓库根目录开始执行。

```sh
cd apps/web
WEB_BASE_URL="$WEB_URL" pnpm exec playwright test --project=layout e2e/layout/voice-pilot.spec.ts
```

端到端录音验收会向指定的 Agent 会话发送任务。使用独立测试会话和不含隐私的录音。启动 Vite 前设置 `DEV_ANYWHERE_VOICE_FIXTURE` 为录音的绝对路径。在开发环境中，浏览器通过 `?voice-fixture=default` 选用录音。生产构建默认关闭这个入口。确保测试 Relay、Proxy 和目标 JSON 会话在线，并将 `WEB_URL` 与 `TEST_SESSION_ID` 设为对应值。要一并验收跨会话浮窗，将 `DEV_ANYWHERE_VOICE_FIXTURE_OTHER_SESSION_ID` 设为同一开发机上的另一个测试会话 ID。

```sh
cd apps/web
WEB_BASE_URL="$WEB_URL" DEV_ANYWHERE_REAL_VOICE_FIXTURE_SMOKE=1 \
  DEV_ANYWHERE_VOICE_FIXTURE_SESSION_ID="$TEST_SESSION_ID" \
  pnpm exec playwright test --project=device-pc-real e2e/pc/real-voice-fixture.spec.ts
```

在浏览器控制台执行 `window.__devAnywhereVoicePilotDiagnostics?.snapshot()` 可以查看事件时序。要核对某次误识别，可按会话 ID 和时间定位 `voice-turns.ndjson` 中的 `asr_final` 和 `copilot_action`，比较 `rawTranscript`、`accumulatedTranscript` 和派发动作的 `text`。再按 `wavFile` 找到录音和对应时间线，对照 `result.utterances` 中的 `definite` 和 `additions.source`，区分第一遍流式结果（`stream`）和第二遍定稿（`two_pass`）。

| 现象                              | 优先检查                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 试听正常，但无法开始听写          | **测试** 只验证合成。检查浏览器麦克风权限、识别资源授权、WebSocket 升级、Origin 和客户端令牌。                             |
| 已有 `ready`，没有 `source-ready` | 检查浏览器的麦克风权限、音频上下文或测试录音地址。                                                                         |
| 有 `transcript-final`，没有派发   | 查看是空分句、`incomplete` 还是 `ignore`。检查草稿、待决审批和聊天队列。                                                   |
| 口头审批被当成聊天消息            | 检查当前会话是否有待决审批、两项 API 访问密钥是否齐全，以及方舟临时令牌和模型调用权限。                                    |
| 没听到回复                        | 依次核对 `agent-result-sent`、`tts-started`、`first-pcm` 和 `tts-finished`，再检查音色对应的合成资源、系统音量和输出设备。 |
| 回到前台后没有声音输入            | 查看 `microphone-restored` 或 `microphone-needs-gesture`。按面板提示点 **重试**，并检查系统麦克风权限。                    |
