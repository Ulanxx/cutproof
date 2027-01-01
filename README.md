# Cutproof

**Patch a shot in a product video.** Plan a replacement from a screenshot, apply a new recording, and verify the result frame by frame. Use Node, CLI, or a local MCP server. A small browser playground is included for A/B review.

Local development preview. No account, cloud service, editor installation, or project database is required. [中文说明](#本地使用)

## Start

Use Node.js 22+ with npm on a platform supported by the FFmpeg and Canvas dependencies.

```sh
npm ci
npm start
```

Open the printed loopback URL in a browser. Choose the original MP4 and a replacement MP4. Match the source resolution, frame rate, and exact number of frames in the shot. Pick **Match & render**, then press **A** and **B** to compare. Download the movie and report before stopping the server.

The browser workflow uses the original soundtrack. The insert's audio is ignored. An optional original SRT is passed through as a sidecar. Captions already burned into replaced pixels disappear unless they are present in the new shot. Use the local narration workflow below for fresh spoken lines and synchronized captions.

## Patch engine

Run `npm ci` in a checkout. A plan covers one shot. For example, take a screenshot from the old video and plan **before** recording the replacement.

```sh
node cli/cutproof.mjs plan old.mp4 --reference frame.png --out shot
# Read shot/plan.cutproof.json and inspect shot/first.png and shot/last.png.
# Record new.mp4 with the specified dimensions, fps and exact frame count.
node cli/cutproof.mjs apply old.mp4 new.mp4 --plan shot/plan.cutproof.json --out take
node cli/cutproof.mjs verify old.mp4 new.mp4 --plan shot/plan.cutproof.json --out take
```

Choose one locator per plan. Use `--reference frame.png` (PNG or JPEG) for a still, `--first 24 --end 96` for an explicit zero-based half-open frame interval, or pass an existing replacement as the second positional MP4 to bind it by checksum. The still matcher compares stable edges across detected shots. Uncertain matches stop before rendering.

```js
import { plan, apply, verify } from './core/index.mjs'

const source = 'old.mp4'
const shot = await plan({ source, reference: 'frame.png', out: 'shot' })
const job = { source, insert: 'new.mp4', plan: shot.plan, out: 'take' }
const result = await apply(job)
const audit = await verify(job)
if (!audit.ok) throw Error('Keep the original')
console.log(result.video, audit.video.picture)
```

- Use new directories for plan and apply. Keep the plan and the result directory together with the input media to reproduce verification. File paths are supplied by the host. The version 1 plan records the source SHA-256, optional insert SHA-256, reason, audio policy and frame geometry. The result receipt binds the plan bytes, insert, MP4 and optional subtitles by SHA-256. These local checksums do not authenticate the author.
- The default `preserve` policy uses the original track. Verification checks decoded PCM over the video duration, so prefer AAC or silent MP4. Lossy audio conversion can fail this check. Supply the same optional `--srt file.srt` for apply and verify. For new speech, plan with `--audio voice`, then apply with `--voice clips.json` and optionally `--progress`. The voice mode checks local pauses, levels and caption pixels.
- Verify re-decodes the video and compares each frame against the insert or original with SSIM (threshold 0.98). In voice mode the caption band is tested separately. The CLI exits nonzero on a failed check. A host should only offer a candidate after a successful verification and keep the original for rollback.

## MCP over stdio

Point your local MCP client at a trusted installation and an existing, dedicated workspace. Example configuration with placeholder absolute paths:

```json
{
  "mcpServers": {
    "cutproof": {
      "command": "node",
      "args": ["/path/to/cutproof/cli/cutproof.mjs", "mcp", "--root", "/path/to/job"]
    }
  }
}
```

Place only the intended input files directly in that workspace. Tools accept leaf names. Paths, URLs and symlinks are rejected. Give each job its own workspace and avoid concurrent writers. The process runs as the local user. Review tool results before sharing them with a remote model, since they can include screenshots and captions.

| Tool | Example input |
| --- | --- |
| `cutproof_plan` | `{"source":"old.mp4","reference":"frame.png","out":"shot"}` |
| `cutproof_apply` | `{"source":"old.mp4","insert":"new.mp4","plan":"shot","out":"take"}` |
| `cutproof_verify` | `{"source":"old.mp4","insert":"new.mp4","plan":"shot","out":"take"}` |

MCP uses the plan **directory name**. The CLI and SDK use the JSON file path. An ambiguous match can return up to three candidate previews in the error response. Ask the host to select a range, then plan with `first` and `end`. In voice mode the MCP apply call accepts `clips` with WAV filenames and text. Inspect both the tool error flag and the verify result's `ok` field.

For a Node host, `withCutproof(absoluteWorkspace, async (call, names, server) => { ... })` from `./cli/client.mjs` provides a short-lived MCP client. Use `call('plan', args)`, `call('apply', args)`, and `call('verify', args)`. The host owns media, version history and adoption. No model provider, recorder or editor is bundled.

### Preflight a voice patch

For a new voiceover the sequence is `plan → check_voice → apply → verify`. A host can check the voice before it has a replacement recording. Example calls inside `withCutproof`:

```js
const source = 'old.mp4'
const plan = 'voice-shot'
const { voiceBudget } = await call('plan', { source, reference: 'frame.png', audio: 'voice', out: plan })
console.log(voiceBudget) // Use this when writing and recording the new lines.
const clips = [{ file: 'one.wav', text: 'Open the report.' }, { file: 'two.wav', text: 'Choose Export.' }]
const fit = await call('check_voice', { source, plan, clips })
if (!fit.ready) return console.log(fit.issues, fit.deltaSeconds, fit.next)
const job = { source, plan, insert: 'new.mp4', out: 'voice-take' }
await call('apply', { ...job, clips, progress: true })
const audit = await call('verify', job)
if (!audit.ok) throw Error('Keep the original and inspect the audit.')
```

- The voice plan writes `voice-budget.json`. `speechSpanSeconds` includes pauses between phrases and excludes retained original audio and measured quiet margins. With unknown margins (`null`), `spanMeasured` is false. `targetSpokenSeconds` also reserves suggested phrase gaps. The rough Mandarin text budget assumes 4.5 syllables per second. Count numbers as pronounced.
- `cutproof_check_voice` (Node API `checkVoice`) runs the WAVs through the audio mix and AAC encoder in a temporary directory. It checks the decoded audio before automatic seam repair. A positive entry or exit delta means excess silence. Change the lines or recording speed and repeat with the new files. A passing audio check still requires video rendering and verification.
- Inspect MCP errors as JSON in the first text block. For example, `VOICE_OVERFLOW` reports the zero-based `diagnostics.clipIndex`, remaining capacity and a lower bound on the overrun. Decoding stops early on oversized clips. The engine never cuts spoken words to force a fit. A failed seam check includes measurements and suggested changes when available.

## Legacy CLI

```sh
node cli/cutproof.mjs locate original.mp4 insert.mp4
node cli/cutproof.mjs render original.mp4 insert.mp4 --srt original.srt --out out/take-1
```

The output must be a new directory. A successful run writes movie.mp4, report.json and, when available, movie.srt. It never changes the input files. Without arguments the CLI starts the browser workspace.

### Fit a local voice recording

Use a clean, landscape 1280 × 720 replacement shot with room for captions, plus a source with speech and quiet gaps around both cuts. Provide short WAV files and text in order in clips.json. Paths are relative to the JSON file.

```json
[
  {"file":"line-one.wav","text":"Open the project."},
  {"file":"line-two.wav","text":"Choose the new export option."}
]
```

```sh
node cli/cutproof.mjs render original.mp4 insert.mp4 --voice clips.json --srt original.srt --out out/take-2
```

The narration replaces **all** audio in the selected interval, including any underlying soundtrack. Use short, single-line phrases. Cutproof measures original pauses and loudness, fits the recordings at normal speed, and checks the resulting caption pixels and audio. It can retry once by redistributing silence and rebuilding captions. It stops when a safe fit is unavailable. The optional `--progress` flag carries over the bottom strip for an existing red progress bar on narrated recordings.

## Integration

An editor can invoke the CLI or call the local module with absolute paths.

```js
import { findScene, replaceScene } from './core/index.mjs'

const scene = findScene({source, insert})
const result = await replaceScene({source, insert, out, srt})
```

The scene interval uses zero-based frames, inclusive start and exclusive end. The report contains the scene candidates, frame counts, similarity scores and output checksum. Each editor owns its own version history and approval state. No editor code, user account, credentials or external speech service is needed. The caller can swap local voice recordings for the output of any speech provider by supplying an ordered array of WAV paths and text in `clips`.

## Scope and data

- Local constant-frame-rate MP4, up to 256 MiB per video, ten minutes and 60 fps. The browser must support the source codec for preview.
- The automatic locator looks for hard cuts and shared, stable visual details. MP4-to-MP4 matching also requires equal length. Unrelated layouts, repeated scenes, and ambiguous matches can fail. This tool does not record applications or infer which product features are outdated.
- The processing engine checks sampled frames and compares every frame with its reference. Similarity checks can reject highly textured or noisy footage. A passing score does not establish that the words are technically correct.
- The server listens on 127.0.0.1. It streams uploads into temporary local storage, keeps up to three recent results during the session and clears its workspace on normal shutdown. Downloaded files and CLI outputs belong to the user. Unexpected termination may leave temporary files behind.
- To transfer the project, clone the repository, run npm ci and copy only the input and result files you intend to keep. To stop using it, stop the local process. There is no shared database or background service.
- Run `npm test` for synthetic media tests. See [NOTICE](NOTICE) for attribution. This development package is private and has not been published to npm.

## 本地使用

拾帧是一个可嵌入的视频补丁引擎。通过 Node、CLI 或 MCP 调用 `plan → apply → verify`。可先给原片和一张参考图，取得镜头首尾画面、分辨率、帧率和目标帧数，再录制新镜头。也可直接提交已录好的等长插片，或指定左闭右开的帧区间。每份补丁覆盖一个镜头。原片始终保留，接入方负责最终采用与回滚。


在项目目录执行 `npm ci` 和 `npm start`，用浏览器打开终端打印的本机地址。选取原片和同分辨率、同帧率、同帧数的替换镜头，点击 **Match & render**。按 A、B 切换同一位置的画面，关闭服务前下载成片。

网页入口保留原声，原始 SRT 可作为外挂字幕导出。若需要替换旁白，使用命令行传入逐句 WAV 和对应文本。当前支持边界明确、存在稳定视觉特征的镜头。遇到多个候选无法区分时会停止，原片保留。


配音模式下，先让 `cutproof_plan` 使用 `audio: "voice"` 测量原片两端的静音。按 `voiceBudget.targetSpokenSeconds` 写旁白，逐句录制 WAV，再调用 `cutproof_check_voice` 预检。若 `ready` 为假，按 `next` 提示调整并复测。预检通过后用相同顺序的录音和文本调用 `cutproof_apply`，最后以 `cutproof_verify` 的复验结果为准。
