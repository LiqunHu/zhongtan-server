// 步骤1b：用已抓的 header 数据（NDJSON）按 日期时间(精确到分)+主题+发件人 定位，候选逐封验证附件名
process.chdir('/home/zhongtan/zhongtan-server')
const fs = require('fs')
const edi = require('/home/zhongtan/zhongtan-server/util/EdiMail')
const { openBox, closeBox } = edi._internal
const ND = '/tmp/edi_hdr.ndjson'

const norm = (s) => String(s || '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim()
const baseName = (s) => norm(s).split('/').pop()
const parseCsv = (text) => {
  text = text.replace(/^\uFEFF/, '')
  const rows = []; let row = [], f = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++ } else { q = false } } else { f += c } }
    else if (c === '"') { q = true }
    else if (c === ',') { row.push(f); f = '' }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = '' }
    else if (c === '\r') { } else { f += c }
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row) }
  return rows.filter(r => r.length > 1)
}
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
  const out = { A: [], B: [] }
  try {
    const all = fs.readFileSync(ND, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    console.log('SCAN n=' + all.length)
    const opened = await openBox(false)
    imap = opened.imap

    const lists = [
      { key: 'A', file: '/tmp/replaycsv/未读取邮件清单.csv' },
      { key: 'B', file: '/tmp/replaycsv/全部附件未入库清单.csv' }
    ]
    for (const L of lists) {
      if (!fs.existsSync(L.file)) { console.log('NOFILE ' + L.file); continue }
      const items = parseCsv(fs.readFileSync(L.file, 'utf8')).slice(1).map(r => ({
        seq: norm(r[0]), date: norm(r[1]), from: norm(r[2]), topic: norm(r[3]), att: norm(r[4])
      })).filter(x => x.seq)
      console.log('LIST ' + L.key + ' n=' + items.length)
      let okn = 0
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        const k = fullKey(it.date)
        let cands = all.filter(m => fullKey(m.d) === k && m.t.indexOf(it.topic) >= 0 && m.f.indexOf(it.from) >= 0)
        if (!cands.length) {
          const dk = dayKey(it.date)
          cands = all.filter(m => dayKey(m.d) === dk && m.t.indexOf(it.topic) >= 0 && m.f.indexOf(it.from) >= 0)
        }
        if (!cands.length) {
          out[L.key].push(Object.assign({}, it, { uid: 0, err: '无候选' }))
          console.log('NOCAND ' + L.key + ' #' + (i + 1) + ' key=' + k)
          continue
        }
        const atts = it.att.split(';').map(baseName).filter(Boolean)
        let picked = null
        for (let c = 0; c < cands.length && c < 5; c++) {
          const names = await fetchStruct(imap, cands[c].u, 20 * 1000)
          if (names && atts.some(a => names.indexOf(a) >= 0)) { picked = Object.assign({}, cands[c], { attachments: names }); break }
        }
        if (picked) {
          okn++
          out[L.key].push(Object.assign({}, it, { uid: picked.u, subject: picked.t, mailDate: picked.d, attachments: picked.attachments }))
          console.log('OK ' + L.key + ' #' + (i + 1) + ' uid=' + picked.u + ' 候选=' + cands.length + ' key=' + k)
        } else {
          out[L.key].push(Object.assign({}, it, { uid: 0, err: '附件不符', cands: cands.map(c => c.u).slice(0, 5), candN: cands.length, key: k }))
          console.log('ATTFAIL ' + L.key + ' #' + (i + 1) + ' 候选=' + cands.length + ' key=' + k + ' 首个uid=' + (cands[0] && cands[0].u))
        }
      }
      console.log('LISTDONE ' + L.key + ' ok=' + okn + '/' + items.length)
    }
    fs.writeFileSync('/tmp/edi_locate.json', JSON.stringify(out))
    console.log('DONE cost=' + ((Date.now() - t0) / 1000).toFixed(0) + 's')
  } catch (e) {
    console.log('ERROR ' + e.message)
  } finally {
    if (imap) { try { closeBox(imap) } catch (e) { } }
  }
  process.exit(0)
}
main()
