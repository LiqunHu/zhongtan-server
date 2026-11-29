// 步骤1c 补漏：对未命中的条目把候选验证上限提到 15，重新定位
process.chdir('/home/zhongtan/zhongtan-server')
const fs = require('fs')
const edi = require('/home/zhongtan/zhongtan-server/util/EdiMail')
const { openBox, closeBox } = edi._internal
const ND = '/tmp/edi_hdr.ndjson'
const LOC = '/tmp/edi_locate.json'

const norm = (s) => String(s || '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim()
const baseName = (s) => norm(s).split('/').pop()
const fullKey = (s) => {
  const m = String(s || '').match(/(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})/)
  if (!m) return ''
  return Number(m[1]) + m[2].toUpperCase() + m[3] + ' ' + String(m[4]).padStart(2, '0') + ':' + m[5]
}
const dayKey = (s) => fullKey(s).split(' ')[0]
const collectNames = (struct, out) => {
  if (!struct) return
  if (Array.isArray(struct)) { struct.forEach(s => collectNames(s, out)); return }
  if (struct.childNodes) { collectNames(struct.childNodes, out); return }
  const p = struct.params || {}
  const d = (struct.disposition && struct.disposition.params) || {}
  const name = d.filename || p.name || p['file-name'] || ''
  const n = norm(name)
  if (n) out.push(baseName(n))
}
const fetchStruct = (imap, uid, timeoutMs) => new Promise((resolve) => {
  let fin = false
  const done = (v) => { if (!fin) { fin = true; resolve(v) } }
  const timer = setTimeout(() => done(null), timeoutMs)
  const names = []
  try {
    const f = imap.fetch(String(uid), { bodies: '', struct: true })
    f.on('message', (msg) => { msg.once('attributes', (a) => collectNames(a.struct, names)) })
    f.once('error', () => { clearTimeout(timer); done(null) })
    f.once('end', () => { clearTimeout(timer); done(names) })
  } catch (e) { clearTimeout(timer); done(null) }
})

const main = async () => {
  const t0 = Date.now()
  let imap = null
  try {
    const all = fs.readFileSync(ND, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    const loc = JSON.parse(fs.readFileSync(LOC, 'utf8'))
    const opened = await openBox(false)
    imap = opened.imap
    for (const key of ['A', 'B']) {
      const items = loc[key] || []
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (it.uid > 0) continue
        const k = fullKey(it.date)
        let cands = all.filter(m => fullKey(m.d) === k && m.t.indexOf(it.topic) >= 0 && m.f.indexOf(it.from) >= 0)
        if (!cands.length) {
          const dk = dayKey(it.date)
          cands = all.filter(m => dayKey(m.d) === dk && m.t.indexOf(it.topic) >= 0 && m.f.indexOf(it.from) >= 0)
        }
        const atts = String(it.att).split(';').map(baseName).filter(Boolean)
        let picked = null
        for (let c = 0; c < cands.length && c < 15; c++) {
          const names = await fetchStruct(imap, cands[c].u, 20 * 1000)
          if (names && atts.some(a => names.indexOf(a) >= 0)) { picked = Object.assign({}, cands[c], { attachments: names }); break }
        }
        if (picked) {
          items[i] = Object.assign({}, it, { uid: picked.u, subject: picked.t, mailDate: picked.d, attachments: picked.attachments })
          delete items[i].err; delete items[i].cands
          console.log('FIX OK ' + key + ' #' + (i + 1) + ' uid=' + picked.u + ' 候选=' + cands.length)
        } else {
          console.log('FIX FAIL ' + key + ' #' + (i + 1) + ' 候选=' + cands.length + ' key=' + k + ' att=' + String(it.att).slice(0, 50))
        }
      }
      const okn = items.filter(x => x.uid > 0).length
      console.log('FIXDONE ' + key + ' ok=' + okn + '/' + items.length)
    }
    fs.writeFileSync(LOC, JSON.stringify(loc))
    console.log('DONE cost=' + ((Date.now() - t0) / 1000).toFixed(0) + 's')
  } catch (e) {
    console.log('ERROR ' + e.message)
  } finally {
    if (imap) { try { closeBox(imap) } catch (e) { } }
  }
  process.exit(0)
}
main()
