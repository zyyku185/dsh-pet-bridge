# dsh-pet-bridge

给 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 桌宠一副嗓子，顺便让她能替你记事。

她本来只会冒气泡。装上这个 DSH 插件之后，她能：

- 用 **edge-tts 神经音色**（默认 `zh-CN-XiaoyiNeural` 晓伊）把话念出来，而不是打字给你看；
- 在你**需要授权**或**有问题等你回答**的时候开口喊你，错过就再喊（90 秒 × 4 次，可调）；
- 把**待办**念给你听，念完自动撤掉那条提醒；
- 记住你说过的一些事，下次聊到相关话题时想得起来。

> 这是个人自用工具的公开版本。它服务于「一只桌宠」这一个用途，不承诺长期跟进 dsh-pet / DSH / edge-tts 的上游变化。

## 它是什么、不是什么

- **是** DSH 的宿主插件（Cordis bundle），注册 14 个 `pet_*` 工具，靠 HTTP 调 dsh-pet 挂出来的 `/dsh-pet-7340` 接口。
- **不是**桌宠本体。**不包含任何美术素材**（立绘、动画、表情包、字体）**和任何音色**。
- **只支持 Windows**：播放走 `winmm.dll` 的 MCI，兜底启动器走 PowerShell。

## 环境要求

| 依赖 | 说明 |
|---|---|
| Windows 10 / 11 | 必须。Linux / macOS 跑不了 |
| DSH | 支持 bundle 插件的版本（`dsh plugin add` 可用） |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 0.4.x | 路由前缀写死 `/dsh-pet-7340`，换了版本可能要改 `index.js` 里的 `ROUTE` |
| Python 3 + `edge_tts` | **可选但想要声音就必须有**：`python -m pip install edge-tts` |

没装 Python 也能用：她照常冒泡、照常提醒，只是不出声。`~/.dsh/dsh-pet-bridge/reminder.log` 里会留一行 `tts no python → 只冒泡`。

## 安装

```powershell
# 1) 装桌宠本体（如果还没装）
dsh plugin --profile desktop add dsh-pet

# 2) 装本插件（从本仓库目录）
dsh plugin --profile desktop add link:<本仓库绝对路径>

# 或者从打包好的 tgz 装（适合拷到别的机器）
npm pack
dsh plugin --profile desktop add file:dsh-pet-bridge-0.9.0.tgz
```

装完**完全退出 DSH（含托盘）再打开**——宿主插件只在启动时加载。

`link:` 方式装的是源码目录，改完代码重启 DSH 就生效，不用打包也不用升版本号。`file:`（tgz）方式改完必须升版本号重新打包，否则包管理器会认为已是最新。

## 语音

只有一路音色：**edge-tts**。合成失败会重试一次，仍失败就安静——宁可不出声，也不换成第二个人的声音。

```js
// 换音色 / 音高 / 称呼
pet_voice({ voice: 'zh-CN-XiaoxiaoNeural' })
pet_voice({ pitch: 8 })          // +8Hz 是偏「萌」的口味，默认 0
pet_voice({ address: '老大' })    // 念白里怎么称呼你，默认「主人」
pet_voice({ list: true })        // 看可选音色
```

可用中文音色：`XiaoyiNeural`（活泼，默认）、`XiaoxiaoNeural`（温暖）、`YunxiNeural`（阳光）、`YunjianNeural`（激情）、`YunxiaNeural`（可爱）、`YunyangNeural`（播音）、`liaoning-XiaobeiNeural`（东北话）、`shaanxi-XiaoniNeural`（陕西话）。

合成一句约 1~2 秒，所以有两层加速：启动时把固定念白**预热**进缓存，以及按「音色+音高+语速+文本」哈希缓存的 mp3（默认上限 300 条，自动清旧）。缓存目录 `~/.dsh/dsh-pet-bridge/tts-cache/`，随时可删。

## 工具

| 工具 | 作用 |
|---|---|
| `pet_say` | 冒泡 + 朗读一句话 |
| `pet_react` | 按情绪演一小段（动画 + 表情 + 台词） |
| `pet_anim` | 直接播音色目录里的动画 |
| `pet_catalog` | 看这只桌宠有什么动画/表情 |
| `pet_move` | 移动 / 甩飞 |
| `pet_work` | 推工作状态（思考/干活/完成/出错…） |
| `pet_sleep` | 睡觉 / 叫醒 |
| `pet_clear` | 收起气泡 |
| `pet_state` | 读状态（含余额、语音设置） |
| `pet_announce` | 自动播报模式 |
| `pet_voice` | 语音设置 |
| `pet_remind` | 定时提醒（写进她自己的待办） |
| `pet_memory` | 记忆库（status/list/search/add/forget/rebuild） |
| `pet_api` | 直接调任意接口的逃生通道 |

## 配置

`~/.dsh/dsh-pet-bridge/settings.json`，每次现读，改完不用重启。

| 键 | 默认 | 说明 |
|---|---|---|
| `voice` | `true` | 朗读总开关 |
| `edgeVoice` | `zh-CN-XiaoyiNeural` | 音色 |
| `address` | `"主人"` | 念白里怎么称呼你 |
| `voicePitch` | `0` | 音高偏移 Hz（-50~50） |
| `voiceRate` | `0` | 语速（-10~10） |
| `announceMode` | `"smart"` | `off` / `error` / `smart`（长任务完成+出错）/ `all` |
| `approvalReminder` | `true` | 授权提醒（90 秒 × 4 次，误点前一直喊） |
| `questionVoice` | `true` | 提问提醒是否出声（只喊一次） |
| `remindVoice` | `true` | 待办到点是否念 |
| `memoryEnabled` | `true` | 记忆库 |

## 排查

日志：`~/.dsh/dsh-pet-bridge/reminder.log`（超 1 MB 自动轮转成 `.1`）。

| 日志里的字样 | 含义 |
|---|---|
| `tts synth 1234ms` | 合成成功 |
| `tts cache-hit` | 走缓存，没联网 |
| `tts synth gave up → 只冒泡不出声` | 两次都失败（网络/时长/接口变了） |
| `tts no python → 只冒泡` | 没找到带 edge_tts 的 python |
| `announce fire` / `skip: short` / `skip: kind=…` | 播报为什么开/为什么没开 |
| `fire kind=approval` / `sent ok` | 授权提醒发出去了 |

Python 探测顺序：`DSH_PET_PYTHON` 环境变量 → DSH 自带 python → PATH 里的 `python` / `py`。要指定就用：

```powershell
$env:DSH_PET_PYTHON = 'C:\Python312\python.exe'
```

## 兼容性

| dsh-pet | bridge |
|---|---|
| 0.4.x | 0.9.x |

`ROUTE = '/dsh-pet-7340'` 是写死的：dsh-pet 换路由前缀，这里所有调用会 404。装之前先确认版本。

## 已知问题

- **只有 Windows**，且没有第二个音色可以退：合成失败就是没声。
- edge-tts 是微软 Edge「大声朗读」的非官方客户端，**接口随时可能变**（历史上因为 `Sec-MS-GEC` 令牌换算法集体 403 过一次）。变了就等上游更新。
- 不包含 dsh-pet 的任何素材，所以装完看到的立绘/动画**来自 dsh-pet 在你机器上的安装**，不是本仓库提供的。

## 许可与免责

代码以 [MIT](LICENSE) 发布，随你改、随你用、随你转售，保留版权声明即可。

但它**不提供**任何音色或美术素材：

- 语音由微软 Edge 的在线合成服务生成，**不是**本项目的产物，商用/再分发请走 [Azure AI Speech](https://learn.microsoft.com/azure/ai-services/speech-service/) 的正式订阅；
- 桌宠的立绘、动画、表情包版权归 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 及其素材作者所有。

本项目按「现状」提供，不附带任何担保；上游一改就可能坏，坏了自己修或提 issue。
