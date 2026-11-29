// 批次 A/B 回放：dry 只解析不写库；run 走 readEdiMail replay
// 用法：node replay_run.js dry A   |   node replay_run.js run A
process.chdir('/home/zhongtan/zhongtan-server')
const fs = require('fs')
const moment = require('/home/zhongtan/zhongtan-server/node_modules/moment')
const edi = require('/home/zhongtan/zhongtan-server/util/EdiMail')
const model = require('/home/zhongtan/zhongtan-server/app/model')
const GLBConfig = require('/home/zhongtan/zhongtan-server/util/GLBConfig')
const { openBox, closeBox, fetchMail, parseEvents, matchDepot } = edi._internal

const MODE = process.argv[2] || 'dry'
const LIST = process.argv[3] || 'A'
const LOC = '/tmp/edi_locate.json'

const headerText = (headers, key) => {
  if (!headers) return ''
  try {
    const v = headers.get(key)
    if (!v) return ''
    return v.text || v.value || String(v)
  } catch (e) { return '' }
}

const main = async () => {
  const t0 = Date.now()
  const loc = JSON.parse(fs.readFileSync(LOC, 'utf8'))
  const items = (loc[LIST] || []).filter(x => x.uid > 0)
  console.log('MODE=' + MODE + ' LIST=' + LIST + ' 可回放=' + items.length + '/' + (loc[LIST] || []).length)
  const skipped = (loc[LIST] || []).filter(x => !x.uid)
  skipped.forEach(x => console.log('SKIP-LOCATE ' + JSON.stringify({ seq: x.seq, err: x.err, att: String(x.att).slice(0, 40) })))

  const ediDepots = await model.zhongtan_edi_depot.findAll({ where: { state: GLBConfig.ENABLE } })
  console.log('DEPOTS=' + ediDepots.length)

  if (MODE === 'run') {
    const uids = items.map(x => x.uid).sort((a, b) => a - b)
    const stats = await edi.readEdiMail(ediDepots, { mode: 'replay', uids: uids, markSeen: false })
    console.log('RUN_STATS ' + JSON.stringify(stats))
    process.exit(0)
  }

  // dry：只读解析
  let imap = null
  const rows = []
  try {
    const opened = await openBox(false)
    imap = opened.imap
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      let mail
      try { mail = await fetchMail(imap, it.uid) } catch (e) {
        rows.push({ uid: it.uid, err: '拉取失败 ' + e.message })
        console.log('FETCHFAIL uid=' + it.uid + ' ' + e.message)
        continue
      }
      const from = headerText(mail.headers, 'from')
      const subject = headerText(mail.headers, 'subject')
      const depot = matchDepot(ediDepots, from)
      const atts = (mail.attachments || []).map(a => a.filename)
      const evs = []
      if (depot) {
        (mail.attachments || []).forEach((a) => {
          const text = String(a.content ? a.content.toString('utf8') : '').replace(/\r\n/g, '')
          if (!/UNB\+|BGM\+/.test(text)) return
          parseEvents(depot, text).forEach(e => {
            const day = e.ediDate && String(e.ediDate).length >= 8 ? moment(String(e.ediDate).substring(0, 8), 'YYYYMMDD').format('DD/MM/YYYY') : ''
            evs.push({ att: a.filename, t: e.ediType, c: e.containerNo, d: day, bl: e.billNo, carrier: e.carrier })
          })
        })
      }
      rows.push({ uid: it.uid, subject: subject, from: from, depot: depot ? depot.edi_depot_name : '', atts: atts, events: evs })
      console.log('DRY uid=' + it.uid + ' 堆场=' + (depot ? depot.edi_depot_name : '未匹配') + ' 附件=' + atts.length + ' 事件=' + evs.length +
        ' ' + evs.map(e => e.t + ':' + e.c + ':' + e.d).join(' ').slice(0, 120))
    }
  } catch (e) {
    console.log('ERROR ' + e.message)
  } finally {
    if (imap) { try { closeBox(imap) } catch (e) { } }
  }
  fs.writeFileSync('/tmp/dry_out_' + LIST + '.json', JSON.stringify(rows))
  const evTotal = rows.reduce((s, r) => s + (r.events ? r.events.length : 0), 0)
  console.log('DRY_DONE 邮件=' + rows.length + ' 事件=' + evTotal + ' cost=' + ((Date.now() - t0) / 1000).toFixed(0) + 's')
  process.exit(0)
}
main()
