'use strict'

const $ = (id) => document.getElementById(id)
const files = ['source', 'insert', 'srt'].map($)
const videos = [$('original'), $('edited')]
let sourceUrl = null
let result = null
let version = 0
let rendering = false
let seeking = null

const video = () => videos[version]
const ready = (v) => Number.isFinite(v.duration) && v.duration > 0
const duration = () => result?.duration || (ready(videos[0]) ? videos[0].duration : 0)
const time = (seconds) => {
  const tenths = Math.round(Math.max(0, seconds) * 10)
  return (
    String(Math.floor(tenths / 600)).padStart(2, '0') +
    ':' +
    ((tenths % 600) / 10).toFixed(1).padStart(4, '0')
  )
}
function status(message = '', error = false) {
  $('status').classList.toggle('error', error)
  $('status').textContent = message
}
function showPosition() {
  const t = seeking ?? video().currentTime
  $('now').textContent = time(t)
  $('head').style.left = 100 * Math.min(1, t / (duration() || 1)) + '%'
  $('seek').value = t
  $('seek').setAttribute('aria-valuetext', time(t))
}
function icon(id, symbol, text) {
  $(id)
    .querySelector('use')
    .setAttribute('href', '#' + symbol)
  $(id).setAttribute('aria-label', text)
  $(id).title = text
}
function controls() {
  const v = video(),
    loaded = ready(v)
  for (const id of ['play', 'seek', 'full', 'mute']) $(id).disabled = !loaded
  $('a').disabled = !sourceUrl
  $('b').disabled = !result
  $('a').setAttribute('aria-pressed', version === 0)
  $('b').setAttribute('aria-pressed', version === 1)
  $('pick').hidden = !!sourceUrl
  $('pick').disabled = rendering
  videos.forEach((item, i) => {
    item.hidden = !sourceUrl || i !== version
  })
  $('resolution').textContent = loaded ? v.videoWidth + ' × ' + v.videoHeight : 'Preview'
  $('total').textContent = time(duration())
  $('seek').max = duration() || 1
  icon('play', v.paused ? 'play-icon' : 'pause-icon', v.paused ? 'Play' : 'Pause')
  icon('mute', v.muted ? 'quiet' : 'loud', v.muted ? 'Unmute' : 'Mute')
  showPosition()
}
function seek(t) {
  const v = video()
  if (ready(v)) {
    v.currentTime = Math.max(0, Math.min(v.duration, t))
    seeking = null
  } else {
    seeking = t
  }
  showPosition()
}
async function play() {
  const v = video()
  try {
    await v.play()
  } catch (e) {
    if (e.name !== 'AbortError' && v === video())
      status('Playback unavailable. Try a browser that supports this video codec.', true)
  }
}
function toggle() {
  if (!ready(video())) return
  if (video().paused) play()
  else video().pause()
}
function switchTo(i, pos, resume) {
  if (!sourceUrl || (i === 1 && !result)) return
  const previous = video()
  const t = pos ?? seeking ?? previous.currentTime
  const playing = resume ?? !previous.paused
  previous.pause()
  version = i
  seek(t)
  controls()
  if (playing) play()
}
function jump(t) {
  if (result) switchTo(version, Math.max(0, t - 2), true)
}

for (const v of videos) {
  v.addEventListener('loadedmetadata', () => {
    if (v !== video()) return
    if (seeking !== null) seek(seeking)
    controls()
  })
  v.addEventListener('error', () => {
    if (v === video() && v.hasAttribute('src'))
      status('This browser could not play the video. Check the MP4 or try a different codec.', true)
  })
  for (const event of ['play', 'pause', 'ended', 'volumechange']) v.addEventListener(event, controls)
  v.addEventListener('timeupdate', () => {
    if (v === video()) showPosition()
  })
  v.addEventListener('click', toggle)
}
$('play').onclick = toggle
$('a').onclick = () => switchTo(0)
$('b').onclick = () => switchTo(1)
$('entry').onclick = () => jump(result.start)
$('exit').onclick = () => jump(result.end)
$('seek').oninput = (e) => seek(Number(e.target.value))
$('mute').onclick = () => {
  const muted = !video().muted
  videos.forEach((v) => {
    v.muted = muted
  })
}
$('full').onclick = async () => {
  try {
    if (video().requestFullscreen) await video().requestFullscreen()
    else video().webkitEnterFullscreen?.()
  } catch {
    status('Full screen is unavailable in this browser.', true)
  }
}
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.matches('input')) return
  if (e.key.toLowerCase() === 'a') switchTo(0)
  if (e.key.toLowerCase() === 'b') switchTo(1)
  if (e.key === ' ' && !e.target.closest('button, a')) {
    e.preventDefault()
    toggle()
  }
})

function discard(v) {
  v.pause()
  v.removeAttribute('src')
  v.load()
}
function busy(on) {
  rendering = on
  files.forEach((input) => {
    input.disabled = on
  })
  $('remove').disabled = on
  $('render').disabled = on || !files[0].files.length || !files[1].files.length
  $('render').classList.toggle('busy', on)
  $('render').querySelector('span').textContent = on ? 'Matching and rendering…' : 'Match & render'
  $('editor').setAttribute('aria-busy', on)
}
function changed(renewSource) {
  const restoreTime = !renewSource && version === 1 ? video().currentTime : null
  result = null
  seeking = null
  version = 0
  discard(videos[1])
  if (renewSource) {
    discard(videos[0])
    if (sourceUrl) URL.revokeObjectURL(sourceUrl)
    sourceUrl = files[0].files[0] ? URL.createObjectURL(files[0].files[0]) : null
    if (sourceUrl) videos[0].src = sourceUrl
  } else if (restoreTime !== null) seek(restoreTime)
  $('downloads').hidden = $('region').hidden = $('jumps').hidden = true
  $('render').hidden = false
  for (const id of ['movie', 'report', 'captions']) $(id).removeAttribute('href')
  $('hint').textContent = 'The matched shot will be marked on the timeline.'
  for (const input of files) {
    const field = input.closest('.field'),
      name = field.querySelector('.name'),
      file = input.files[0]
    field.classList.toggle('selected', !!file)
    name.textContent = file?.name || name.dataset.title
    input.title = name.textContent
  }
  $('remove').hidden = !files[2].files.length
  status()
  busy(false)
  controls()
}
function accept(input) {
  const file = input.files[0]
  const extension = input === files[2] ? 'srt' : 'mp4'
  const max = extension === 'srt' ? 1_000_000 : 256 * 1024 * 1024
  const invalid =
    file && (file.size > max || !file.size || !file.name.toLowerCase().endsWith('.' + extension))
  if (invalid) input.value = ''
  changed(input === files[0])
  if (invalid)
    status(
      file.size > max
        ? extension === 'srt'
          ? 'Choose an SRT up to 1 MB.'
          : 'Choose an MP4 up to 256 MiB.'
        : 'Choose a nonempty .' + extension + ' file.',
      true,
    )
}
function dropTarget(element, input) {
  element.addEventListener('dragover', (e) => {
    e.preventDefault()
    if (!rendering) element.classList.add('over')
  })
  element.addEventListener('dragleave', (e) => {
    if (!element.contains(e.relatedTarget)) element.classList.remove('over')
  })
  element.addEventListener('drop', (e) => {
    e.preventDefault()
    element.classList.remove('over')
    if (rendering) return
    if (e.dataTransfer.files.length !== 1) {
      status('Drop one file at a time.', true)
      return
    }
    input.files = e.dataTransfer.files
    accept(input)
  })
}
for (const input of files) {
  input.onchange = () => accept(input)
  dropTarget(input.closest('.field'), input)
}
dropTarget($('screen'), files[0])
$('pick').onclick = () => files[0].click()
$('remove').onclick = () => {
  files[2].value = ''
  changed(false)
}
$('reset').onclick = () => {
  files.forEach((input) => {
    input.value = ''
  })
  changed(true)
}

function localResult(path) {
  if (typeof path !== 'string') throw Error('Missing local result.')
  const url = new URL(path, location.href)
  if (url.origin !== location.origin || !url.pathname.startsWith('/result/'))
    throw Error('Invalid local result.')
  return url.href
}
function reveal(data) {
  const { start, end, duration } = data
  if (
    ![start, end, duration].every(Number.isFinite) ||
    start < 0 ||
    end <= start ||
    end > duration + 0.1
  ) {
    throw Error('The renderer returned an invalid time range.')
  }
  const movie = localResult(data.video),
    report = localResult(data.report)
  const captions = data.srt ? localResult(data.srt) : null
  result = data
  $('movie').href = movie
  $('report').href = report
  $('captions').hidden = !captions
  if (captions) $('captions').href = captions
  $('downloads').hidden = $('region').hidden = $('jumps').hidden = false
  $('render').hidden = true
  $('region').style.left = (100 * start) / duration + '%'
  $('region').style.width = (100 * (end - start)) / duration + '%'
  $('entry').querySelector('span').textContent = time(start)
  $('exit').querySelector('span').textContent = time(end)
  $('hint').textContent = 'Press A or B to compare at the same position.'
  status('Matched ' + (end - start).toFixed(2) + ' s · Original audio retained')
  videos[1].src = movie
  switchTo(1, Math.max(0, start - 2), false)
}
$('editor').onsubmit = async (e) => {
  e.preventDefault()
  if (rendering || result || $('render').disabled) return
  const body = new FormData()
  for (const input of files) {
    const file = input.files[0]
    if (file) body.append(input.name, file)
  }
  video().pause()
  busy(true)
  status('Processing locally. Keep this tab open.')
  try {
    const response = await fetch('/api/render', {
      method: 'POST',
      headers: { 'X-Cutproof': 'local' },
      body,
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data?.ok) throw Error(data?.error || 'Could not render the replacement.')
    reveal(data)
  } catch (err) {
    status(err.message || 'The local renderer is unavailable.', true)
  } finally {
    busy(false)
  }
}
changed(true)
