const clamp = (x) => Math.max(0, Math.min(1, x))
const ink = '#102523',
  paper = '#fcf5e2',
  red = '#fa7958',
  gold = '#efc85b'
const font = '"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif'
export const styles = ['focus', 'standard', 'outline', 'off']
export function subtitleStyle(value = 'focus') {
  if (!styles.includes(value)) throw Object.assign(Error('不支持这种字幕样式'), { status: 400 })
  return value
}
function wrap(ctx, s, max) {
  const rows = []
  let line = ''
  for (const token of s.match(/[A-Za-z0-9_.-]+\s*|./gu) || []) {
    if (line && ctx.measureText(line + token).width > max && !/^[，。？！、；：,!?.”」]/.test(token)) {
      rows.push(line.trim())
      line = ''
    }
    line += token
  }
  if (line.trim()) rows.push(line.trim())
  if (rows.length === 2 && rows[1].length <= 4 && !/[a-zA-Z]/.test(rows[0])) {
    const n = Math.round(s.length / 2)
    const j = [n, n + 1, n - 1].find((i) => !/[，。！？、]/.test(s[i]))
    if (j) return [s.slice(0, j), s.slice(j)]
  }
  return rows
}
export function paintCaptions(c, style, s, W, H, progress) {
  if (subtitleStyle(style) === 'off' || !s) return
  const box = (x, y, w, h, r, fill, edge, line) => {
    c.beginPath()
    c.roundRect(x, y, w, h, r)
    c.fillStyle = fill
    c.fill()
    c.strokeStyle = edge
    c.lineWidth = line
    c.stroke()
  }
  const tall = W < H,
    x = tall ? 338 : W / 2,
    y = tall ? H - 222 : H - 72
  const max = tall ? 552 : W - 170
  c.save()
  c.font = '700 38px ' + font
  const rows = wrap(c, s, max)
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  const w = Math.min(max, Math.max(...rows.map((r) => c.measureText(r).width)))
  const count = rows.reduce((n, r) => n + r.length, 0)
  if (style !== 'outline') {
    box(
      x - w / 2 - 24,
      y - rows.length * 26 - 12,
      w + 48,
      rows.length * 52 + 24,
      19,
      ink + 'f8',
      paper + '30',
      2,
    )
  }
  let offset = 0
  rows.forEach((row, i) => {
    const cy = y + (i - (rows.length - 1) / 2) * 51
    if (style === 'outline') {
      c.strokeStyle = ink
      c.lineWidth = 9
      c.lineJoin = 'round'
      c.strokeText(row, x, cy, max)
    }
    c.fillStyle = paper
    c.fillText(row, x, cy, max)
    if (style === 'focus') {
      const pct = clamp((count * (progress * 1.1 + 0.03) - offset) / row.length)
      const width = Math.min(max, c.measureText(row).width)
      c.save()
      c.beginPath()
      c.rect(x - width / 2 - 2, cy - 25, (width + 4) * pct, 50)
      c.clip()
      c.fillStyle = gold
      c.fillText(row, x, cy, max)
      c.restore()
    }
    offset += row.length
  })
  c.restore()
}
