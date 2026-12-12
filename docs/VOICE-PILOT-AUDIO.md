# Voice Pilot 在音乐、导航和多人说话时的拾音

**2026-12-13 实现更新**。0.17.0 采用[百炼实时说话人增强](../apps/relay/src/voice/speaker.ts)，默认关闭。浏览器可选保存录音，启用时录音会经 Relay 送往百炼。详见[使用说明](../README.md#voice-pilot)。下文记录 12 月 12 日的本地原型对照，数据不能用于推断线上增强效果。

## 2026-12-12 调研记录

建议保留百炼转写，优先在本机校验录入提示语。本轮只做原型和评估，未改变 Voice Pilot 的默认行为。

**暂不默认开启目标说话人提取。** 在[本地对照实验](#5-本地对照实验)中，VoxLock 能减少导航和旁人插话造成的漏字、串词，却让带歌声的指令更难识别。桌面浏览器单线程也跟不上实时输入。

下一轮先在不同口音的真人朗读中测误录、误拒和自动重试，再用停车状态下的车内回放做盲测。对比同一手机扬声器、蓝牙车机和独立音源，分别记录末句遗漏、导航串词、纯背景误发、首字等待和连续运行时的积压。提取模型只进入可选实验。遇到过载时停止该次提取，保持原声纹过滤并给出声音提示，绝不静默放行未验证的录音。

## 1. 干扰从哪里进入

[浏览器采集](../apps/web/src/voice/speech-capture.ts)请求单声道、回声消除、自动增益和降噪。[WebRTC VAD](../apps/web/src/voice/web-rtc-vad.ts) 按 16 kHz、20 ms 分帧，判断有没有人声。原型用 CAM++ 判断整段是否像录入者。长句累计 150 帧才检查前 80 帧，即约 3 秒后才有机会放行首批音频，短句在段末检查。

通过检查后，[控制器](../apps/web/src/components/chat/voice-pilot-controller.tsx)把原帧编码为 μ-law，[Relay](../apps/relay/src/voice/asr-ws.ts) 解码为 PCM 后交给百炼。如果用户和导航在同一帧里说话，两者都会被送去识别。调高相似度阈值可能直接丢掉整段。Voice Pilot 的目标是把用户本人的话交给 Agent。可以先提取人声再转写，也可以由一个模型直接返回目标说话人的文字。两条路线都要检查最后送给 Agent 的内容。

## 2. 百炼和阿里云能复用什么

### 只让用户配置一把 Key

**可以保留现有的密钥设置。** [Relay](../apps/relay/src/voice/bailian-provider.ts) 已经拿同一把 Key 做合成与转写。百炼的 [API Key](https://help.aliyun.com/zh/model-studio/get-api-key) 有地域、业务空间和模型权限限制。只要原 Key 在对应地域能调用目标模型，就无需第二个服务账号。尚未验证任何用户的实际授权和账单。

| 路线                                                                                               | 交给 Agent 的内容                            | 取舍                                                                                                   |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 本地提取 + 现有百炼转写                                                                            | 提取后音频的转写                             | 不加云凭证，录入样本可留在本机。第 5 节实测有算力和音乐场景的限制。                                    |
| [Qwen-Audio 3.1 Realtime](https://help.aliyun.com/zh/model-studio/qwen-audio-realtime-user-guides) | 只取用户最终转写，丢弃环境音和模型回答       | 最值得做实时云端对照。官方说明能锁定说话人，但没有保证两人同时说话时，返回的转写会去掉干扰者的每个字。 |
| [Qwen-Audio 3.1 Captioner](https://help.aliyun.com/zh/model-studio/audio-tagging)                  | 录完后分轨，在本机比对声纹，取匹配声道的文字 | 官方提供真正分开的音轨，适合检验上限。需要先上传整段混音并等待异步任务，不支持逐帧输入。               |

**录后分轨的接法。** 以北京地域为例，[Captioner HTTP API](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-captioner-http-api) 示例需同地域的业务空间 ID 和百炼 Key。通过可直接下载的公网 URL 提交不超过 5 分钟的单声道文件，开启 `audio_separation_enabled`。人数超限时任务可能成功却跳过分轨。仅在 `separated=true` 时从 `stems_wav` 读取多声道 WAV，按 `assignment` 映射说话人。声纹唯一匹配后可取其标注，或单独转写对应音轨。这样可以保留本机声纹，但会上传旁人的声音。

### 官方演示和评测的边界

[千问团队演示页](https://qwenaudio.github.io/qwen-audio-3.1-realtime/#demos)提供一段 [81 秒的多人对话录音](https://qwenaudio.github.io/qwen-audio-3.1-realtime/assets/demo/multiparty_stereo_2.mp3)。开头几个人互相聊天，助手在有人向它发问后才于约第 29 秒开口。约第 38 秒有人插话，助手等对方说完再接话。[车载助手演示](https://qwenaudio.github.io/qwen-audio-3.1-realtime/assets/agent/smart-cockpit.mp4)在约 1 分 40 秒开始处理多站点路线。这里的导航由助手执行，和独立导航软件同时播报的条件有区别。

[阿里团队技术报告，第 15–16 页，表 10 和 11](https://arxiv.org/pdf/2609.25176#page=15)中，Full-Duplex-Bench v1.5 的背景人声响应率从 3.0 的 73% 降到 3.1 的 13%。内部多人交互测试中，3.1 有 96% 的会话通过全部判断点。这些指标衡量何时回应。报告未给出单独启用声纹增强的对照，也没有报告导航与用户同时发声时用户原话的字错率。不能将结果换算成 Voice Pilot 的过滤率。

### 实时方案还需验证什么

1. **注册与隐私。** [客户端协议](https://help.aliyun.com/zh/model-studio/fun-audiochat-client-events)要求通过公网可访问的 URL 读取预录语音。可由 Relay 在用户明确选择云端增强后提供短时有效的签名 HTTPS 地址，注册结束或超时即撤销并清除副本，避免引入额外存储账号。这会改变第 3 节的本机录入约定。[百炼临时文件](https://help.aliyun.com/zh/model-studio/get-temporary-file-url)返回 `oss://` 链接，尚未确认声纹注册能读取它。
2. **区分用户原话和模型回答。** [服务端协议](https://help.aliyun.com/zh/model-studio/qwen-audio-realtime-server-events)分别返回用户转写、环境音转写和模型回答。只把确认有效的 `conversation.item.input_audio_transcription.completed` 的 `transcript` 交给 Agent，按会话和 `item_id` 去重。忽略环境音、被撤回的轮次和模型输出。`modalities: ["text"]` 仍可触发模型生成文字回答。[智能轮次模式](https://help.aliyun.com/zh/model-studio/audio-realtime-websocket-access)下未见能同时保留声纹增强、完全关闭推理的参数。丢弃回复不会自动免除[推理费用](https://help.aliyun.com/zh/model-studio/model-pricing)。
3. **适配连接生命周期。** 本地用模拟 WebSocket 回放北京和新加坡两套配置，各测注册成功、失败。给[现有客户端](../apps/relay/src/voice/bailian-asr.ts)只换模型名时，四次都在 `session.updated` 后立即发送缓存音频，模拟注册失败后仍接受最终转写。现有客户端用于普通 ASR，不处理云端注册。接入时要同时等会话就绪和本次声纹注册成功，超时或失败应暂停并语音提示，重连后重新注册。还应适配增量事件、无效轮次撤回和结束流程，以免最后一句被截断。
4. **决定是否采用。** 先用有权使用的测试样本对照现有链路，分别回放单人、仅导航、仅歌曲、两人同声与短句接续。直接记录有效转写的漏字、串入的背景词、最后一句完整性、停说到出字的时间和实际用量。另测只由背景声发出指令时能否拦住。实验期间禁用真实 Agent 执行和审批。上述模拟只验证客户端行为，尚未向云端发送录音。

### 各类接口的差异

- **现用转写**中，[Relay](../apps/relay/src/voice/bailian-asr.ts) 给 `qwen3-asr-flash-realtime` 设置了 `server_vad`、阈值 0.8 和静音 1200 ms。[客户端事件](https://help.aliyun.com/zh/model-studio/qwen-asr-realtime-client-events)支持调节灵敏度和断句，或设 `turn_detection: null` 后手动 `commit`。未见传入目标声纹的字段。更高的阈值可能漏掉轻声指令。
- **其他转写模型**中，[Qwen-Audio 3.1 ASR Streaming / Message](https://help.aliyun.com/zh/model-studio/real-time-speech-recognition-user-guide) 可选手持近讲的 `near_meeting_16k` 或车载免提的 `far_field_meeting_16k`。切换需适配[任务事件和二进制音频](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-streaming-client-events)。[AnalyticDB + Fun-ASR](https://help.aliyun.com/zh/analyticdb/analyticdb-for-mysql/realtime-asr-and-voiceprint) 可异步返回逐句声纹匹配结果，无法据此还原混在同一句中的两路语音。
- **双工对话**方案中，[Qwen-Audio 3.0 / 3.1 Realtime](https://help.aliyun.com/zh/model-studio/fun-audiochat-client-events) 在 `smart_turn` 或 `smart_turn_v2` 下支持说话人增强。首次 `session.update` 的 `turn_detection.voiceprint_audio_urls` 需提供最多 5 个公网可访问的 16 kHz PCM/WAV 地址。[注册失败时对话仍会继续](https://help.aliyun.com/zh/model-studio/audio-realtime-websocket-access)，若要锁定需等 `voiceprint_audio_list.completed`。未验证对输入转写的过滤效果。[IMS AI 实时互动](https://help.aliyun.com/zh/ims/developer-reference/api-ice-2020-11-09-struct-aiagentconfig) 也有显式上传和通话中自动注册两种模式。两者都需要重新评估录音出端和会话协议。

## 3. 录入时先验证提示语

调研时，原型录入逻辑只要求至少 90 帧判为语音（1.8 秒）且声纹向量有效，没校验朗读内容。导航先开口就可能被当成本人。当时的原型约定录入音频留在本机。

1. 建议先在本机排除削波、有效语音太短、首尾两段 CAM++ 向量明显不一致的录音。若用于第 4 节的 VoxLock，至少留出 3 秒清晰独白。以提示音结束为录入起点，失败就清空重录。阈值需用不同设备和口音校准。
2. 保持本机录入可试 [`@sherpaw/kws`](https://github.com/moeru-ai/sherpaw/blob/main/packages/kws/README.md) 在 Worker 中依次检测“接下来”“我的声音”“今天的工作”。预先按词表编码发音，段尾给检测器补静音，按命中顺序判定。[中英模型](https://huggingface.co/moeru-ai/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20)约 13.08 MB，另需[独立 WASM 运行库](https://github.com/moeru-ai/sherpaw)，均标注 Apache-2.0。关键词只能降低误录概率，无法逐字校验、排除重放或证明全程只有一人。
3. 若用户明确同意将录入音频送到百炼，可复用现有 Relay 单独转写一次，去标点和空白后比较整句编辑距离和关键词顺序。仅用最终结果判断是否重录，禁止进入聊天和指令处理。按[模型公开单价](https://help.aliyun.com/zh/model-studio/qwen3-asr-flash-realtime)估算，5 秒录音在北京地域约 0.00165 元，在新加坡地域约 0.0033 元。此路径会改变现有隐私约定。

## 4. 本机处理方案

- 针对**音乐和环境声**，可探测 [`voiceIsolation` 浏览器约束](https://w3c.github.io/mediacapture-extensions/#voiceisolation-constraint)，用 `getSettings()` 确认实际启用情况。它偏向主导人声，无法指定录入者。[GTCRN WASM](https://github.com/sapphi-red/gtcrn-wasm) 可作为普通降噪对照，需 SIMD 及 16 kHz、256 样本的帧缓冲。GTCRN 的结果见第 5 节，系统语音隔离仍待真机验证。
- 对于**旁人单独插话**，[说话人分段](https://github.com/moeru-ai/sherpaw)只标记谁何时发言。[Nomo-pVAD](https://github.com/tuya/nomo-pvad/blob/master/README.zh-CN.md) 每 160 ms 输出目标在说话的概率，可试验能否缩短放行等待。上游提供约 35 MB 的 PyTorch 权重，另需 ERes2NetV2，未见现成浏览器包。两者均不输出分离后的音频。
- 针对**同时说话**，本次验证 [VoxLock](https://github.com/arbazsiddiqui/voxlock)。其[流式实现](https://github.com/arbazsiddiqui/voxlock/blob/main/voxlock/core.py)用 48,000 个单声道浮点样本注册，产生专用的 `enroll_n`、`k`、`v`，不能直接传 CAM++ 向量。用 `stream(sample)` 从首帧开始提取，避免 `live()` 在自动注册前直通原音。建议在 μ-law 编码前处理，按提取结果判断起止和声纹，异常时停止发送并提示重试。

### VoxLock 的浏览器成本

[上游演示](https://github.com/arbazsiddiqui/voxlock/blob/main/demo/worker.js)使用 ONNX Runtime Web 的 WASM 后端。[两份权重](https://huggingface.co/arbazsiddiqui/voxlock/tree/main/onnx/v2)合计 FP16 约 47.5 MiB，默认 INT8 约 74 MiB，运行库另计。演示收到整段录音后按最多 100 个 8 ms 步长分批运算，非跨源隔离页面只用一个线程。实时接入需在 Worker 中跨块保留循环网络状态和重叠相加缓冲，结束时排空尾帧。

[作者实测](https://github.com/arbazsiddiqui/voxlock#performance)的 24 ms 仅为算法延迟。Xeon 单线程、原生 INT8、20/40/80 ms 输入块的实时率（计算时间除以音频时长）为 1.10/0.77/0.61。应在目标手机浏览器上测持续实时率、首字延迟、峰值内存及发热。用同一批中文短指令分别混入纯音乐、歌词、导航和另一位说话人，另测仅背景发声，统计本人漏字、背景串词和误触发次数。英文通话基准不能替代这组测试。

### 分发条件

[VoxLock 模型卡](https://huggingface.co/arbazsiddiqui/voxlock)和代码标注 [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)，分发时附许可证、保留相关署名和 [NOTICE](https://github.com/arbazsiddiqui/voxlock/blob/main/NOTICE)，注明修改。运行库另保留 MIT 声明，演示录音中有非商业授权素材，不随包分发。

[REAL-TSE](https://github.com/REAL-TSE/wesep-real-tse) 明确第三方参数沿用上游许可。[WeSpeaker ECAPA 模型卡](https://huggingface.co/Wespeaker/wespeaker-voxceleb-ecapa-tdnn512)标注 Apache-2.0，[WeSpeaker 预训练说明](https://github.com/wenet-e2e/wespeaker/blob/master/docs/pretrained.md#model-license)对 VoxCeleb 权重写明 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。发布前需核对所用版本并保留来源、作者、许可证链接和改动说明。

## 5. 本地对照实验

这些结果来自开发机上的独立实验，产品尚未接入候选模型。没有采集用户录音或调用百炼。浏览器和本地识别器收到的是数字混音，未覆盖车厢回声、车机扬声器、蓝牙麦克风、系统回声消除或真实手机的发热降频。

### 5.1 首次录入

在 Chromium 151 和 WebKit 26.5 中运行 [Sherpa-ONNX 中英关键词模型](https://k2-fsa.github.io/sherpa/onnx/kws/pretrained_models/index.html)（2025-12-20 版）和 `@sherpaw/kws@0.3.0` 的 WASM 内核。每次提供 40 ms 单声道音频，结束补 1 秒静音用于排空，按顺序检查第 3 节的三个关键词。两个引擎结果一致。

| 输入                                   | 三个关键词均按顺序命中 |
| -------------------------------------- | ---------------------: |
| 合成语音完整朗读提示语                 |                  4 / 4 |
| 仅音乐 9 段、导航 1 段、其他话语 22 段 |                 0 / 32 |
| 朗读和歌曲同时播放，歌曲低 10 dB       |                  4 / 4 |
| 朗读和歌曲同时播放，两路等响           |                  4 / 4 |
| 朗读和导航同时播放，导航低 10 dB       |                  3 / 4 |
| 朗读和导航同时播放，两路等响           |                  2 / 4 |

这能防住本轮只播放背景声导致的误录，仍会放过混音。将录音对半分，再用现有 CAM++ 比较首尾，干净朗读的相似度为 0.826–0.903，等响导航叠加朗读为 0.664–0.838。两组重叠，单一阈值会误判。没有真人朗读同一句提示语的数据，口音、语速、停顿和部分命中仍待验证。

独立下载的关键词模型和 WASM 分别为 13.08 MB、12.48 MB。加上原型声纹资源约 40.62 MB，合计约 66.2 MB（解压后，未计 JS）。只在用户主动启用声纹时准备，模型全部就绪再播放提示音。录入失败时用声音提示重读，自动回到等待朗读状态，期间暂停发送音频。

### 5.2 同时说话与音乐

每个场景使用同一批 19 段话，共 133 组输入，每组走三条路径。对照组为现有声纹锁定。另两组分别在语音活动检测前加 VoxLock 或 GTCRN，后续都使用仓库里的 WebRTC VAD、CAM++ 声纹判断和 μ-law 编解码。收集每段通过的帧，按顺序拼接交给本地 [SenseVoice INT8](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models)（2025-09-09，zh，ITN 开启）识别。未模拟线上断句和网络传输。

- **合成指令**使用 macOS 的 Tingting、Meijia、Reed、Flo 各读三条相同的中文指令，原稿共 252 字。按删除、插入、替换之和除以原稿总字数计算字错率，忽略标点、空白和大小写，空结果计全漏。数值越低越好。
- **真人录音**使用 [Sherpa-ONNX 的说话人示例](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models)，三人各用独立录音注册，剩余七条用于测试。没有人工标注，用同一识别器对干净音频的输出共 101 字作为参照，右三列只表示与干净转写的差异率，不能当作真实字错率。
- **背景声**用另一段真人录音、系统合成的导航，以及 [librosa 示例音频](https://github.com/librosa/librosa/blob/main/librosa/util/example_data/index.json)中的 Karissa Hobbs《Let's Go Fishin'》和 Kevin MacLeod 演奏的《糖梅仙子之舞》。采样率 16 kHz，背景提前 1 秒开始并多播放 2 秒。等响指各自片段的均方根幅度相等，低 10 dB 指背景均方根幅度约为人声的 32%。这不对应车机的音量刻度。

| 场景         | 合成 · 现有 | 合成 · VoxLock | 合成 · GTCRN | 真人 · 现有 | 真人 · VoxLock | 真人 · GTCRN |
| ------------ | ----------: | -------------: | -----------: | ----------: | -------------: | -----------: |
| 安静         |        2.4% |           1.6% |         2.4% |        0.0% |           0.0% |         7.9% |
| 导航等响     |       59.9% |          33.7% |        52.4% |       96.0% |           9.9% |        94.1% |
| 导航低 10 dB |       28.2% |          13.9% |        22.6% |       34.7% |           8.9% |        32.7% |
| 另一人等响   |       89.7% |          19.0% |        84.5% |       93.1% |          16.8% |        95.0% |
| 歌曲等响     |       18.7% |          36.9% |        33.3% |       35.6% |          53.5% |        70.3% |
| 歌曲低 10 dB |        2.4% |           7.5% |         4.0% |        4.0% |           7.9% |         1.0% |
| 纯音乐等响   |       15.5% |          21.8% |        22.2% |        9.9% |          10.9% |         2.0% |

**导航和旁人同时说话时，VoxLock 的改善最明显。** 合成指令与另一人等响时，现有链路 12 条有 9 条没有转写结果，加 VoxLock 后 12 条都有结果。等响导航下仍有 33.7% 字错率，离可靠执行指令还有距离。

**歌声会让同一个模型产生反效果。** 额外对照中，绕过本地语音活动和声纹判断，直接对整段做相同编解码与转写，等响歌曲下合成指令字错率从原始混音的 9.5% 增至提取后的 16.7%。恢复两项判断后分别是 18.7% 和 36.9%。提取本身与后续筛选都有影响，尚未分解两项判断各自的贡献。GTCRN 在纯音乐场景对两批语料影响方向不同，也不适合默认全量启用。

### 5.3 浏览器能否跟上

音质实验使用 VoxLock 1.3.1 的原生 ONNX Runtime，FP16 v2 权重、80 ms 一块、显式指定独立的录入样本，逐段排空尾帧。一个 2.98 秒的参考样本末尾补零至 3 秒，仅用于对照实验。GTCRN 使用 `@sapphi-red/gtcrn-wasm@0.0.3`，每帧 256 个样本，补齐并校正一帧延迟。

性能另用 [VoxLock 上游 Worker](https://github.com/arbazsiddiqui/voxlock/blob/ece71a250e31c13b9a02700d51f65c0b8a8eae1e/demo/worker.js) 和[同版模型](https://huggingface.co/arbazsiddiqui/voxlock/tree/1df3074af3359070ec1c08d9627f3a28d711b9b9/onnx/v2)测试。改成每批 10 步（80 ms），传入 3 秒参考音，整段输入已在内存。Apple M4 Pro，单段 5.26 秒，两次运行，计入录入推理和重建，排除下载及加载。表中为每秒音频所需的计算秒数，超过 1 会积压。

| 桌面浏览器引擎 |    单线程 | 跨源隔离、四线程 |
| -------------- | --------: | ---------------: |
| Chromium 151   |      1.30 |        0.44–0.45 |
| WebKit 26.5    | 1.40–1.43 |        0.46–0.47 |

[ONNX Runtime Web 多线程](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html)依赖浏览器能力及跨源隔离。模型 49.84 MB，演示版 WASM 11.25 MB，叠加现有声纹和关键词资源，合计约 127 MB（解压后，未计 JS）。不能根据这台桌面机的结果承诺 iPhone、安卓手机或后台运行的实时性。
