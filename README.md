# Cutproof

Update one shot in a product video. Cutproof finds the matching scene, replaces its picture, checks the result, and lets you compare the two versions at the same playhead position.

Local development preview. No account, cloud service, editor installation, or project database is required. [中文说明](#本地使用)

## Start

Use Node.js 22+ with npm on a platform supported by the FFmpeg and Canvas dependencies.

```sh
npm ci
npm start
```

Open the printed loopback URL in a browser. Choose the original MP4 and a replacement MP4. Match the source resolution, frame rate, and exact number of frames in the shot. Pick **Match & render**, then press **A** and **B** to compare. Download the movie and report before stopping the server.

The browser workflow uses the original soundtrack. The insert's audio is ignored. An optional original SRT is passed through as a sidecar. Captions already burned into replaced pixels disappear unless they are present in the new shot. Use the local narration workflow below for fresh spoken lines and synchronized captions.

## CLI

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
- The locator looks for hard cuts, equal length and shared, stable visual details. Unrelated layouts, repeated scenes, and ambiguous matches can fail. This tool does not record applications or infer which product features are outdated.
- The processing engine checks sampled frames and compares every frame with its reference. Similarity checks can reject highly textured or noisy footage. A passing score does not establish that the words are technically correct.
- The server listens on 127.0.0.1. It streams uploads into temporary local storage, keeps up to three recent results during the session and clears its workspace on normal shutdown. Downloaded files and CLI outputs belong to the user. Unexpected termination may leave temporary files behind.
- To transfer the project, clone the repository, run npm ci and copy only the input and result files you intend to keep. To stop using it, stop the local process. There is no shared database or background service.
- Run `npm test` for synthetic media tests. See [NOTICE](NOTICE) for attribution. This development package is private and has not been published to npm.

## 本地使用

在项目目录执行 `npm ci` 和 `npm start`，用浏览器打开终端打印的本机地址。选取原片和同分辨率、同帧率、同帧数的替换镜头，点击 **Match & render**。按 A、B 切换同一位置的画面，关闭服务前下载成片。

网页入口保留原声，原始 SRT 可作为外挂字幕导出。若需要替换旁白，使用命令行传入逐句 WAV 和对应文本。当前支持边界明确、存在稳定视觉特征的镜头。遇到多个候选无法区分时会停止，原片保留。
