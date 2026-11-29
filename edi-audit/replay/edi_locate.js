// 步骤1（三键定位）：全量只抓 header（无 MIME 结构）→ 按 主题+日期+发件人 匹配清单 → 候选单封验证附件名
process.chdir('/home/zhongtan/zhongtan-server')
const fs = require('fs')
const edi = require('/home/zhongtan/zhongtan-server/util/EdiMail')
const { openBox, closeBox } = edi._internal

const ND = '/tmp/edi_hdr.ndjson'
const BATCH = 100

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
const pickHeader = (buf, key) => {
  const lines = buf.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (new RegExp('^' + key + ':', 'i').test(lines[i])) {
      let v = lines[i].replace(new RegExp('^' + key + ':', 'i'), '')
      let j = i + 1
      while (j < lines.length && /^[ \t]/.test(lines[j])) { v += ' ' + lines[j]; j++ }
      return norm(v)
    }
  }
  return ''
}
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
const dayKey = (dateStr) => {
  // "Fri, 30 Oct 2026 08:08:04 +0300 (EAT)" -> "30OCT2026"
  const m = String(dateStr || '').match(/(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/)
  return m ? (Number(m[1]) + m[2].toUpperCase() + m[3]) : ''
}

const fetchRange = (imap, from, to, timeoutMs) => new Promise((resolve) => {
  let fin = false
  const recs = []
  const done = () => { if (!fin) { fin = true; resolve(recs) } }
  const timer = setTimeout(() => { done() }, timeoutMs)
  try {
    const f = imap.seq.fetch(from + ':' + to, { bodies: 'HEADER.FIELDS (FROM SUBJECT DATE)', struct: false })
    f.on('message', (msg) => {
      const rec = { u: 0, f: '', t: '', d: '' }
      msg.once('attributes', (a) => { rec.u = Number(a.uid || 0) })
      msg.on('body', (stream) => {
        let buf = ''
        stream.on('data', (c) => { buf += c.toString('utf8') })
        stream.on('end', () => {
          try {
            rec.f = pickHeader(buf, 'From')
            rec.t = pickHeader(buf, 'Subject')
            rec.d = pickHeader(buf, 'Date')
          } catch (e) { }
        })
      })
      msg.once('end', () => { if (rec.u) recs.push(rec) })
    })
    f.once('error', (e) => { clearTimeout(timer); done() })
    f.once('end', () => { clearTimeout(timer); done() })
  } catch (e) { clearTimeout(timer); done() }
})

const fetchStruct = (imap, uid, timeoutMs) => new Promise((resolve) => {
  let fin = false
  const done = (v) => { if (!fin) { fin = true; resolve(v) } }
  const timer = setTimeout(() => done(null), timeoutMs)
  const names = []
  try {
    const f = imap.uid.fetch(String(uid), { bodies: '', struct: true })
    f.on('message', (msg) => {
      msg.once('attributes', (a) => collectNames(a.struct, names))
    })
    f.once('error', () => { clearTimeout(timer); done(null) })
    f.once('end', () => { clearTimeout(timer); done(names) })
  } catch (e) { clearTimeout(timer); done(null) }
})

const main = async () => {
  const t0 = Date.now()
  let imap = null
  try {
    const opened = await openBox(false)
    imap = opened.imap
    const box = opened.box || {}
    const total = Number((box.messages && box.messages.total) || 0)
    console.log('LOWBOX total=' + total + ' uidvalidity=' + box.uidvalidity)

    // 已抓过的 seq 跳过（支持续跑）
    let grabbed = 0
    if (fs.existsSync(ND)) {
      fs.readFileSync(ND, 'utf8').split('\n').forEach(l => { if (l.trim()) grabbed++ })
    }
    console.log('RESUME grabbed=' + grabbed)
    const startFrom = grabbed + 1

    for (let from = startFrom; from <= total; from += BATCH) {
      const to = Math.min(from + BATCH - 1, total)
      const t1 = Date.now()
      const recs = await fetchRange(imap, from, to, 90 * 1000)
      fs.appendFileSync(ND, recs.map(r => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : ''))
      console.log('BATCH ' + from + '-' + to + ' got=' + recs.length +
        ' dt=' + ((Date.now() - t1) / 1000).toFixed(1) + 's elapsed=' + ((Date.now() - t0) / 1000).toFixed(0) + 's')
    }

    // 汇总匹配
    const all = fs.readFileSync(ND, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    console.log('SCAN total=' + all.length)
    const lists = [
      { key: 'A', file: '/tmp/replaycsv/未读取邮件清单.csv' },
      { key: 'B', file: '/tmp/replaycsv/全部附件未入库清单.csv' }
    ]
    const out = { A: [], B: [] }
    for (const L of lists) {
      if (!fs.existsSync(L.file)) { console.log('NOFILE ' + L.file); continue }
      const items = parseCsv(fs.readFileSync(L.file, 'utf8')).slice(1).map(r => ({
        seq: norm(r[0]), date: norm(r[1]), from: norm(r[2]), topic: norm(r[3]), att: norm(r[4])
      })).filter(x => x.seq)
      console.log('LIST ' + L.key + ' n=' + items.length)
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        const dk = dayKey(it.date)
        const cands = all.filter(m => dayKey(m.d) === dk && m.t.indexOf(it.topic) >= 0 && m.f.indexOf(it.from) >= 0)
        if (cands.length === 0) {
          out[L.key].push(Object.assign({}, it, { uid: 0, err: '三键无候选' }))
          console.log('NOCAND ' + L.key + ' #' + (i + 1) + ' seq=' + it.seq + ' dk=' + dk + ' topic=' + it.topic + ' from=' + it.from)
          continue
        }
        // 候选逐封验证附件名
        let picked = null
        const atts = it.att.split(';').map(baseName).filter(Boolean)
        for (let c = 0; c < cands.length && c < 6; c++) {
          const names = await fetchStruct(imap, cands[c].u, 30 * 1000)
          if (names && atts.some(a => names.indexOf(a) >= 0)) { picked = Object.assign({}, cands[c], { attachments: names }); break }
        }
        if (picked) {
          out[L.key].push(Object.assign({}, it, { uid: picked.u, subject: picked.t, mailDate: picked.d, attachments: picked.attachments }))
          console.log('OK ' + L.key + ' #' + (i + 1) + ' uid=' + picked.u + ' 候选数=' + cands.length)
        } else {
          out[L.key].push(Object.assign({}, it, { uid: 0, err: '候选附件不符', cands: cands.map(c => c.u) }))
          console.log('ATTFAIL ' + L.key + ' #' + (i + 1) + ' 候选uid=' + cands.map(c => c.u).join(','))
        }
      }
      const okn = out[L.key].filter(x => x.uid > 0).length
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
