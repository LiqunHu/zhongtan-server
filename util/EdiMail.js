const moment = require('moment')
const path = require('path')
const fs = require('fs')
const Imap = require('imap')
const MailParser = require('mailparser').MailParser
const config = require('../app/config')
const model = require('../app/model')
const GLBConfig = require('../util/GLBConfig')
const common = require('../util/CommonUtil')
const cal_config_srv = require('../services/zhongtan/equipment/OverdueCalculationConfigServer')
const empty_stock_srv = require('../services/zhongtan/equipment/EmptyStockManagementServer')
const cal_demurrage_srv = require('../services/zhongtan/equipment/ExportDemurrageCalculationServer')
const freight_srv = require('../services/zhongtan/logistics/ShipmentListServer')
const customer_srv = require('../services/zhongtan/configuration/CustomerServer')

const logger = require('../app/logger').createLogger(__filename)

const tb_invoice_containers = model.zhongtan_invoice_containers
const tb_vessel = model.zhongtan_invoice_vessel
const tb_bl = model.zhongtan_invoice_masterbl
const tb_export_containers = model.zhongtan_export_container
const tb_shipment_list = model.zhongtan_logistics_shipment_list
const tb_export_proforma_containers = model.zhongtan_export_proforma_container
const tb_email = model.zhongtan_edi_mail
const tb_email_task = model.zhongtan_edi_mail_task
const tb_edi_pending = model.zhongtan_edi_pending
const tb_edi_cursor = model.zhongtan_edi_mail_cursor

// 配置项均可缺省：config.ediMail 未配置时使用这里的默认值，避免依赖配置文件先上线
const EDI_CFG = Object.assign({
  mailbox: (config.sysEdiMailConfig && config.sysEdiMailConfig.user) || 'edi@sinotaship.com',
  archiveDir: 'edi_archive',
  maxPerRun: 200,
  maxRetry: 3,
  pendingPerRun: 200,
  // 待匹配池放弃阈值：每 5 分钟一轮，288 轮 ≈ 24 小时。
  // 原来硬编码 5 轮（25 分钟），箱/舱单常滞后数小时才录入，等于直接丢数据
  pendingMaxRetry: 288,
  keepArchiveDays: 90,
  // 超时兜底（毫秒）：node-imap 在连接被静默掐断时既不报错也不回调，
  // 任何一个 await 悬住都会把 ScheduleServer 里的运行锁一起锁死，只能重启进程
  openTimeout: 60000, // 建连 + 登录 + 打开收件箱
  cmdTimeout: 60000, // 单条 IMAP 命令（search / addFlags）
  fetchTimeout: 120000, // 单封邮件拉取
  runTimeout: 900000, // 整轮上限，超过强制断连并退出本轮
  reportTo: ''
}, config.ediMail || {})

// 会写空箱库存的 EDI 类别：34进场 36出场 44卸船 46装船
const EMPTY_STOCK_TYPES = ['34', '36', '44', '46']

// 任务状态：0处理中 1成功 2失败 3未匹配堆场 4部分待匹配 5忽略(非EDI)
const STATUS = {
  PROCESSING: '0',
  OK: '1',
  FAIL: '2',
  NO_DEPOT: '3',
  PENDING: '4',
  IGNORE: '5'
}

// 待匹配原因：1舱单未找到 2箱未找到 3托单未找到
const REASON = {
  BL_NOT_FOUND: '1',
  CONTAINER_NOT_FOUND: '2',
  PROFORMA_NOT_FOUND: '3'
}

// 给任意 Promise 加超时：超时即 reject，避免上层 await 永久悬挂
const withTimeout = (promise, ms, label) => {
  const limit = Number(ms || 0)
  if (!limit || limit <= 0) {
    return promise
  }
  let timer = null
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error((label || '操作') + ' 超时 ' + limit + 'ms')), limit)
    if (timer.unref) {
      timer.unref()
    }
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) {
      clearTimeout(timer)
    }
  })
}

// 连接已断（broken 已 reject）时立刻失败，不必等满超时
const guarded = (promise, broken, ms, label) => {
  const raced = broken ? Promise.race([promise, broken]) : promise
  return withTimeout(raced, ms, label)
}

const safeMoment = (value, format) => {
  if (value === undefined || value === null || value === '') {
    return ''
  }
  const m = format ? moment(value, format) : moment(value)
  return m.isValid() ? (format ? m.format(format) : m) : ''
}

// 每轮独立连接，用完必关：原先模块级单例连接既不 end()，又每轮重复注册监听
// 三个出口都必须能 settle（成功 / 出错 / 超时），否则外层运行锁无法释放
const openBox = readOnly => new Promise((resolve, reject) => {
  const options = Object.assign({}, config.sysEdiMailConfig)
  options.tlsOptions = options.tlsOptions || { rejectUnauthorized: false }
  // node-imap 自带的超时只覆盖到登录，显式给上，避免默认值缺失时静默等死
  options.connTimeout = options.connTimeout || EDI_CFG.openTimeout
  options.authTimeout = options.authTimeout || EDI_CFG.openTimeout
  const imap = new Imap(options)
  let settled = false
  let timer = null
  // 连接建立之后再断掉时，用它把错误抛给正在等回调的 search / fetch
  let rejectBroken = null
  const broken = new Promise((resolve, rejectBrokenFn) => {
    rejectBroken = rejectBrokenFn
  })
  broken.catch(() => {})
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const fail = err => {
    if (settled) {
      return
    }
    settled = true
    clearTimer()
    try {
      imap.end()
    } catch (e) {
      // ignore
    }
    reject(err)
  }
  timer = setTimeout(() => fail(new Error('打开EDI邮箱超时 ' + EDI_CFG.openTimeout + 'ms')), EDI_CFG.openTimeout)
  if (timer.unref) {
    timer.unref()
  }
  imap.once('ready', () => {
    // ready 之后 once('error', fail) 已失效，只记日志会让正在 await 的命令永远不返回
    imap.on('error', err => {
      logger.error('EDI IMAP连接异常: ' + (err && err.message))
      if (settled && rejectBroken) {
        rejectBroken(err || new Error('IMAP连接异常'))
      }
    })
    imap.once('end', () => {
      if (settled && rejectBroken) {
        rejectBroken(new Error('IMAP连接已断开'))
      }
    })
    imap.openBox('INBOX', readOnly, (err, box) => {
      if (err) {
        return fail(err)
      }
      settled = true
      clearTimer()
      resolve({ imap: imap, box: box, broken: broken })
    })
  })
  imap.once('error', fail)
  imap.connect()
})

const closeBox = imap => {
  try {
    imap.end()
  } catch (e) {
    // ignore
  }
}

const searchUids = (imap, criteria) => new Promise((resolve, reject) => {
  imap.search(criteria, (err, uids) => {
    if (err) {
      return reject(err)
    }
    resolve(uids || [])
  })
})

const fetchMail = (imap, uid) => new Promise((resolve, reject) => {
  let headers = null
  const attachments = []
  let messageCount = 0
  let parsedCount = 0
  let finished = false
  let timer = null

  const done = () => {
    if (finished) {
      return
    }
    finished = true
    if (timer) {
      clearTimeout(timer)
    }
    resolve({ headers: headers, attachments: attachments })
  }

  // 附件流可能在正文解析结束后还在落数据，留一点等待再交回
  const waitAll = deadline => {
    if (finished) {
      return
    }
    if (parsedCount >= messageCount && messageCount > 0) {
      return done()
    }
    if (Date.now() > deadline) {
      return done()
    }
    setTimeout(() => waitAll(deadline), 100)
  }

  let fetcher
  try {
    fetcher = imap.fetch(uid, { bodies: '' })
  } catch (e) {
    return reject(e)
  }
  if (!fetcher) {
    return reject(new Error('fetch返回空'))
  }

  fetcher.on('message', msg => {
    messageCount++
    let mailparser
    msg.on('body', stream => {
      mailparser = new MailParser()
      mailparser.on('headers', h => {
        headers = h
      })
      mailparser.on('data', data => {
        if (data.type !== 'attachment') {
          return
        }
        const chunks = []
        const filename = data.filename || ('unnamed_' + attachments.length)
        data.content.on('data', chunk => chunks.push(chunk))
        data.content.on('end', () => {
          attachments.push({ filename: filename, content: Buffer.concat(chunks) })
        })
        data.content.on('error', err => logger.error('EDI附件读取失败: ' + err.message))
        try {
          data.release()
        } catch (e) {
          // ignore
        }
      })
      mailparser.on('end', () => {
        parsedCount++
      })
      mailparser.on('error', err => {
        logger.error('EDI邮件正文解析失败: ' + err.message)
        parsedCount++
      })
      stream.pipe(mailparser)
    })
    msg.once('error', err => logger.error('EDI邮件拉取失败: ' + err.message))
  })
  fetcher.once('error', err => {
    if (!finished) {
      finished = true
      reject(err)
    }
  })
  fetcher.once('end', () => {
    timer = setTimeout(() => waitAll(Date.now() + 2000), 50)
  })
})

const headerText = (headers, key) => {
  if (!headers) {
    return ''
  }
  try {
    const value = headers.get(key)
    if (!value) {
      return ''
    }
    return value.text || value.value || String(value)
  } catch (e) {
    return ''
  }
}

const matchDepot = (ediDepots, from) => {
  if (!ediDepots || !ediDepots.length || !from) {
    return null
  }
  for (let i = 0; i < ediDepots.length; i++) {
    const depot = ediDepots[i]
    if (!depot.edi_depot_sender_email) {
      continue
    }
    const senderEmails = String(depot.edi_depot_sender_email).split(';')
    for (let j = 0; j < senderEmails.length; j++) {
      const se = senderEmails[j]
      if (!se) {
        continue
      }
      if (String(from).indexOf(se) >= 0 || se.indexOf(String(from)) >= 0) {
        return depot
      }
    }
  }
  return null
}

const regExec = (expression, target) => {
  if (!expression) {
    return null
  }
  try {
    const reg = eval(expression)
    return reg.exec(target)
  } catch (e) {
    return null
  }
}

const splitSegments = (ediStr, isWharf) => {
  const datas = String(ediStr).split("'")
  const indexs = []
  for (let i = 0; i < datas.length; i++) {
    if (isWharf) {
      if (datas[i].indexOf('BGM+') >= 0) {
        indexs.push(i)
      }
    } else if (datas[i].indexOf('TDT+20') >= 0 || datas[i].indexOf('TDT+1') >= 0) {
      indexs.push(i)
    }
  }
  if (!indexs.length) {
    return []
  }
  const segments = []
  if (indexs.length === 1) {
    segments.push(datas.slice(indexs[0]).join('`'))
  } else {
    for (let ii = 0; ii < indexs.length - 1; ii++) {
      const next = ii + 1
      segments.push(datas.slice(indexs[ii], indexs[next]).join('`'))
      if (next >= indexs.length - 1) {
        segments.push(datas.slice(indexs[next]).join('`'))
      }
    }
  }
  return segments
}

// 按生产配置里的正则逐段解析：一封 CODECO 可能混排 BGM+34 与 BGM+36，必须逐段取类型
const parseEvents = (depot, ediStr) => {
  const isWharf = depot.edi_depot_is_wharf === GLBConfig.ENABLE
  const segments = splitSegments(ediStr, isWharf)
  const events = []
  const gateRegex = depot.edi_depot_gate_in_out_regex
  const cntRegex = depot.edi_depot_cnt_regex
  const dmtRegex = depot.edi_depot_dmt_regex

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    let gate = ''
    let carrier = ''
    let billNo = ''
    let containerNo = ''
    let ediDate = ''

    const gateResult = regExec(gateRegex, segment)
    if (gateResult && gateResult.length > 1) {
      gate = gateResult[1]
    }
    if (!gate) {
      // 场站类邮件按 TDT 分段，BGM 段落在第一个 TDT 之前，回退到整封里取类型
      // （与原实现一致，避免分段后取不到 gate 而整封丢失）
      const wholeGate = regExec(gateRegex, ediStr)
      if (wholeGate && wholeGate.length > 1) {
        gate = wholeGate[1]
      }
    }
    if (!gate) {
      continue
    }

    const cnResult = regExec(cntRegex, segment)
    if (cnResult && cnResult.length > 1) {
      containerNo = cnResult[1]
    }
    const dtmResult = regExec(dmtRegex, segment)
    if (dtmResult && dtmResult.length > 1) {
      ediDate = dtmResult[1]
    }

    if (depot.edi_depot_carrier_regex) {
      const carrierRegexs = String(depot.edi_depot_carrier_regex).split(';')
      for (let c = 0; c < carrierRegexs.length; c++) {
        if (!carrierRegexs[c]) {
          continue
        }
        const car = regExec(carrierRegexs[c], ediStr)
        if (car && car.length > 1) {
          carrier = car[1]
        }
      }
    }

    if (depot.edi_depot_bl_regex) {
      const blRegexs = String(depot.edi_depot_bl_regex).split(';')
      for (let b = 0; b < blRegexs.length; b++) {
        if (!blRegexs[b]) {
          continue
        }
        const bl = regExec(blRegexs[b], segment)
        if (bl && bl.length > 1) {
          billNo = bl[1]
        }
      }
    }

    let formateCarrier = carrier
    if (billNo && billNo.indexOf('COSU') >= 0) {
      formateCarrier = 'COSCO'
    } else if (billNo && billNo.indexOf('OOLU') >= 0) {
      formateCarrier = 'OOCL'
    }

    events.push({
      depot: depot.edi_depot_name,
      isWharf: depot.edi_depot_is_wharf,
      ediType: gate,
      carrier: formateCarrier,
      billNo: billNo,
      containerNo: containerNo,
      ediDate: ediDate,
      raw: segment
    })
  }
  return events
}

const writeArchive = (uid, filename, content) => {
  try {
    const dir = path.join(process.cwd(), EDI_CFG.archiveDir, moment().format('YYYYMMDD'))
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const safeName = String(filename || 'unnamed').replace(/[\\/:*?"<>|]/g, '_')
    const filePath = path.join(dir, uid + '_' + safeName)
    fs.writeFileSync(filePath, content)
    return filePath
  } catch (e) {
    logger.error('EDI附件归档失败: ' + e.message)
    return ''
  }
}

const getCursor = async mailbox => {
  let cursor = await tb_edi_cursor.findOne({
    where: { cursor_mailbox: mailbox, state: GLBConfig.ENABLE }
  })
  if (!cursor) {
    cursor = await tb_edi_cursor.create({
      cursor_mailbox: mailbox,
      cursor_uidvalidity: 0,
      cursor_last_uid: 0
    })
  }
  return cursor
}

const findTask = async (uid, attachmentName) => {
  return await tb_email_task.findOne({
    where: { task_mail_uid: uid, task_attachment_name: attachmentName }
  })
}

const updateTask = async (task, patch) => {
  Object.assign(task, patch)
  await task.save()
  return task
}

// 审计表结构保持原样（存量 261 万行 / 6.22 GB，不为此加列）。
// 生产列宽偏窄（bl/箱号 20、类型 10、发件人 50），超长会直接报 1406 让整条审计写不进去，
// 这里按列宽截断：箱数据本身已按原值落库，审计只求留痕。
const cutField = (value, max, fieldName) => {
  const str = (value === null || value === undefined) ? '' : String(value)
  if (str.length <= max) {
    return str
  }
  logger.warn('EDI审计字段超长已截断 ' + fieldName + ': ' + str.length + ' > ' + max)
  return str.substring(0, max)
}

const saveAudit = async (ctx, ediData) => {
  const payload = {
    mail_depot_name: cutField(ediData.depot || '', 20, 'mail_depot_name'),
    mail_send_from: cutField(ctx.from || '', 50, 'mail_send_from'),
    mail_send_time: cutField(ctx.sendTime || '', 50, 'mail_send_time'),
    mail_receive_time: cutField(ctx.receiveTime || '', 50, 'mail_receive_time'),
    mail_send_subject: cutField(ctx.subject || '', 200, 'mail_send_subject'),
    mail_send_attachment_name: cutField(ctx.attachmentName || '', 200, 'mail_send_attachment_name'),
    mail_send_attachment_content: ctx.attachmentContent || '',
    mail_edi_type: cutField(ediData.ediType || '', 10, 'mail_edi_type'),
    mail_edi_bl: cutField(ediData.billNo || '', 20, 'mail_edi_bl'),
    mail_edi_container_no: cutField(ediData.containerNo || '', 20, 'mail_edi_container_no'),
    mail_edi_time: cutField(ediData.ediDate || '', 20, 'mail_edi_time')
  }
  await tb_email.create(payload)
}

const savePending = async (ctx, ediData, reason) => {
  const containerNo = ediData.containerNo || ''
  const ediDate = ediData.ediDate || ''
  try {
    let exists = await tb_edi_pending.findOne({
      where: {
        pending_mail_uid: ctx.uid || 0,
        pending_attachment_name: ctx.attachmentName || '',
        pending_container_no: containerNo,
        pending_edi_type: ediData.ediType || '',
        pending_edi_date: ediDate,
        status: '0'
      }
    })
    if (exists) {
      return exists
    }
    return await tb_edi_pending.create({
      pending_mail_uid: ctx.uid || 0,
      pending_attachment_name: ctx.attachmentName || '',
      pending_depot_name: ediData.depot || '',
      pending_is_wharf: ediData.isWharf || '0',
      pending_edi_type: ediData.ediType || '',
      pending_container_no: containerNo,
      pending_bl: ediData.billNo || '',
      pending_carrier: ediData.carrier || '',
      pending_edi_date: ediDate,
      pending_reason: reason || '',
      status: '0',
      retry_count: 0
    })
  } catch (e) {
    logger.error('EDI待匹配池写入失败: ' + e.message)
    return null
  }
}

// 更新箱EDI信息
// 返回：updated / exists / pending / partial / skip
const updateContainerEdi = async (ediData, options) => {
  options = options || {}
  const isWharf = ediData.isWharf
  const ediType = ediData.ediType
  const containerNo = ediData.containerNo
  if (!containerNo) {
    return { result: 'skip', reason: '箱号为空' }
  }
  if (!ediData.ediDate || String(ediData.ediDate).length < 8) {
    return { result: 'skip', reason: 'EDI日期为空' }
  }
  // 非法日期不能格式化落库：moment 的 invalid 值 format 出来是字面量 "Invalid date"，
  // 会被当成日期字符串存进 varchar 字段，下游解析时一路告警
  const ediDayMoment = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD', true)
  if (!ediDayMoment.isValid()) {
    return { result: 'skip', reason: 'EDI日期非法:' + ediData.ediDate }
  }
  const ediDay = ediDayMoment.format('DD/MM/YYYY')

  if (isWharf && isWharf === GLBConfig.ENABLE) {
    if (ediType === '34' || ediType === '46') {
      // 出口记录码头进场和装船时间
      let billNo = ''
      if (ediData.billNo) {
        if (common.isNumber(ediData.billNo)) {
          if (ediData.carrier && 'COSCO'.indexOf(ediData.carrier) >= 0) {
            billNo = 'COSU' + ediData.billNo
          } else {
            billNo = 'OOLU' + ediData.billNo
          }
        } else {
          billNo = ediData.billNo
        }
      }
      let excon = ''
      let proexcon = ''
      if (billNo && (billNo.indexOf('COSU') >= 0 || billNo.indexOf('OOLU') >= 0)) {
        // 舱单
        excon = await tb_export_containers.findOne({
          where: {
            state: GLBConfig.ENABLE,
            export_container_bl: billNo,
            export_container_no: containerNo
          },
          order: [['export_container_id', 'DESC']]
        })
        if (!excon) {
          const queryStr = `select * from tbl_zhongtan_export_container where state = '1' and export_container_bl = ?
                            and (export_container_no is null or export_container_no = '') order by export_container_id limit 1`
          const outCon = await model.simpleSelect(queryStr, [billNo])
          if (outCon && outCon.length > 0) {
            excon = await tb_export_containers.findOne({
              where: {
                state: GLBConfig.ENABLE,
                export_container_id: outCon[0].export_container_id
              }
            })
            if (excon) {
              excon.export_container_no = containerNo
            }
          }
        }
        // 托单
        proexcon = await tb_export_proforma_containers.findOne({
          where: {
            state: GLBConfig.ENABLE,
            export_container_bl: billNo,
            export_container_no: containerNo
          },
          order: [['export_container_id', 'DESC']]
        })
      } else {
        let queryStr = `select * from tbl_zhongtan_export_container where state = '1' and export_container_no = ? and created_at > ? order by export_container_id DESC limit 1`
        const loadingCon = await model.simpleSelect(queryStr, [containerNo, moment().subtract(3, 'months').format('YYYY-MM-DD HH:mm:ss')])
        if (loadingCon && loadingCon.length > 0) {
          excon = await tb_export_containers.findOne({
            where: {
              state: GLBConfig.ENABLE,
              export_container_id: loadingCon[0].export_container_id
            }
          })
        }
        queryStr = `select * from tbl_zhongtan_export_proforma_container where state = '1' and export_container_no = ? and created_at > ? order by export_container_id DESC limit 1`
        const loadingCon2 = await model.simpleSelect(queryStr, [containerNo, moment().subtract(3, 'months').format('YYYY-MM-DD HH:mm:ss')])
        if (loadingCon2 && loadingCon2.length > 0) {
          proexcon = await tb_export_proforma_containers.findOne({
            where: {
              state: GLBConfig.ENABLE,
              export_container_id: loadingCon2[0].export_container_id
            }
          })
        }
      }
      let updated = false
      if (excon) {
        if (ediType === '34') {
          excon.export_container_edi_wharf_gate_in_date = ediDay
        } else {
          excon.export_container_edi_loading_date = ediDay
        }
        await excon.save()
        updated = true
      }
      // 更新托单
      if (proexcon) {
        if (ediType === '34') {
          proexcon.export_container_edi_wharf_gate_in_date = ediDay
        } else {
          proexcon.export_container_edi_loading_date = ediDay
        }
        await proexcon.save()
        updated = true
        try {
          await cal_demurrage_srv.calculationDemurrage2Shipment(proexcon.export_vessel_id, proexcon.export_container_bl, proexcon.export_container_no, '')
        } catch (e) {
          logger.error('EDI更新托单滞期费失败: ' + e.message)
        }
      }
      if (!updated) {
        return {
          result: 'pending',
          reason: billNo ? REASON.BL_NOT_FOUND : REASON.CONTAINER_NOT_FOUND
        }
      }
      return { result: 'updated' }
    } else if (ediType === '36' || ediType === '44') {
      // 进口记录码头出场和卸船时间
      const incon = await tb_invoice_containers.findOne({
        where: {
          state: GLBConfig.ENABLE,
          invoice_containers_no: containerNo
        },
        order: [['invoice_containers_id', 'DESC']]
      })
      if (!incon) {
        return { result: 'pending', reason: REASON.CONTAINER_NOT_FOUND }
      }
      if (ediType === '36') {
        incon.invoice_containers_gate_out_terminal_date = ediDay
      } else {
        incon.invoice_containers_edi_discharge_date = ediDay
      }
      await incon.save()
      return { result: 'updated' }
    }
    return { result: 'skip', reason: '未知EDI类别:' + ediType }
  }

  // 堆场
  if (ediType === '34') {
    // 进口还箱进场
    const incon = await tb_invoice_containers.findOne({
      where: {
        state: GLBConfig.ENABLE,
        invoice_containers_no: containerNo
      },
      order: [['invoice_containers_id', 'DESC']]
    })
    if (!incon) {
      return { result: 'pending', reason: REASON.CONTAINER_NOT_FOUND }
    }
    const alreadyRead = incon.invoice_containers_edi_read && incon.invoice_containers_edi_read !== '0'
    if (alreadyRead && !options.force) {
      // 已经读取过EDI文件并且场站一致，保持原有的计数逻辑
      incon.invoice_containers_edi_read = (parseInt(incon.invoice_containers_edi_read) + 1) + ''
      await incon.save()
      return { result: 'exists' }
    }

    incon.invoice_containers_depot_name = ediData.depot
    incon.invoice_containers_actually_return_edi_depot_name = ediData.depot
    incon.invoice_containers_actually_return_edi_date = ediData.ediDate
    incon.invoice_containers_actually_return_date = ediDay
    // 标记来源：只有 EDI 邮件写入的还箱日才允许触发规则①（已还箱）判定
    incon.invoice_containers_edi_return_source = 'EDI'
    incon.invoice_containers_edi_read = '1'

    // 已开票或已出收据的箱，只补日期，不重算金额（避免改账）
    const invoiced = !!(incon.invoice_containers_empty_return_invoice_date || incon.invoice_containers_empty_return_receipt_date)

    const bl = await tb_bl.findOne({
      where: {
        invoice_vessel_id: incon.invoice_vessel_id,
        invoice_masterbi_bl: incon.invoice_containers_bl,
        state: GLBConfig.ENABLE
      }
    })
    if (!bl || !bl.invoice_masterbi_destination) {
      await incon.save()
      return { result: 'partial', reason: REASON.BL_NOT_FOUND }
    }

    try {
      const blNo = String(incon.invoice_containers_bl || '')
      let chargeCarrier = 'COSCO'
      if (blNo.indexOf('COS') >= 0) {
        chargeCarrier = 'COSCO'
      } else if (blNo.indexOf('OOLU') >= 0) {
        chargeCarrier = 'OOCL'
      }
      const vessel = await tb_vessel.findOne({
        where: { invoice_vessel_id: incon.invoice_vessel_id }
      })
      let dischargeDate = vessel ? vessel.invoice_vessel_ata : ''
      if (incon.invoice_containers_edi_discharge_date) {
        dischargeDate = incon.invoice_containers_edi_discharge_date
      }
      // EDI 到达即按报文日期计算实际口径，不再因已开票/已出收据而跳过
      // 只写 actually_* 实际口径，不动 empty_* 开票口径，避免直接改账
      const dischargePort = bl.invoice_masterbi_destination.substring(0, 2)
      let freeDays = 0
      if (incon.invoice_containers_empty_return_overdue_free_days) {
        freeDays = parseInt(incon.invoice_containers_empty_return_overdue_free_days)
      } else {
        freeDays = await cal_config_srv.queryContainerFreeDays(bl.invoice_masterbi_cargo_type, dischargePort, chargeCarrier, incon.invoice_containers_size, dischargeDate)
      }
      const calResult = await cal_config_srv.demurrageCalculation(freeDays, dischargeDate, incon.invoice_containers_actually_return_date, bl.invoice_masterbi_cargo_type, dischargePort, chargeCarrier, incon.invoice_containers_size, vessel ? vessel.invoice_vessel_ata : '')
      if (calResult && calResult.diff_days !== -1) {
        incon.invoice_containers_actually_return_overdue_days = calResult.overdue_days
        incon.invoice_containers_actually_return_overdue_amount = calResult.overdue_amount
      }
      if (!incon.invoice_containers_empty_return_date) {
        // 还没有开票口径，直接跟随实际口径
        incon.invoice_containers_empty_return_date = incon.invoice_containers_actually_return_date
        incon.invoice_containers_empty_return_overdue_days = incon.invoice_containers_actually_return_overdue_days
        incon.invoice_containers_empty_return_overdue_amount = incon.invoice_containers_actually_return_overdue_amount
      } else if (invoiced && (String(incon.invoice_containers_empty_return_overdue_days) !== String(incon.invoice_containers_actually_return_overdue_days)
        || String(incon.invoice_containers_empty_return_overdue_amount) !== String(incon.invoice_containers_actually_return_overdue_amount))) {
        // 已开票/已出收据但实际口径变了：标记需红冲重开（前端显示红色 UNINVOICE）
        incon.invoice_containers_empty_return_edit_flg = GLBConfig.ENABLE
      }
      if (incon.invoice_containers_actually_return_date && dischargeDate) {
        // 集装箱使用天数， gate in date - dischatge date
        incon.invoice_containers_detention_days = moment(incon.invoice_containers_actually_return_date, 'DD/MM/YYYY').diff(moment(dischargeDate, 'DD/MM/YYYY'), 'days')
      }
      await incon.save()
      try {
        await customer_srv.importDemurrageCheck(incon.invoice_containers_customer_id)
      } catch (e) {
        logger.error('EDI更新客户滞期费检查失败: ' + e.message)
      }
      return { result: 'updated' }
    } catch (e) {
      await incon.save()
      logger.error('EDI还箱滞期费计算失败，仅写入日期: ' + e.message)
      return { result: 'partial', reason: '滞期费计算失败:' + e.message }
    }
  } else if (ediType === '36') {
    // 出口提箱出场
    let billNo = ''
    if (ediData.billNo) {
      if (common.isNumber(ediData.billNo)) {
        if (ediData.carrier && 'COSCO'.indexOf(ediData.carrier) >= 0) {
          billNo = 'COSU' + ediData.billNo
        } else {
          billNo = 'OOLU' + ediData.billNo
        }
      } else {
        billNo = ediData.billNo
      }
    }
    let updated = false
    if (billNo && (billNo.indexOf('COSU') >= 0 || billNo.indexOf('OOLU') >= 0)) {
      let excon = await tb_export_containers.findOne({
        where: {
          state: GLBConfig.ENABLE,
          export_container_bl: billNo,
          export_container_no: containerNo
        },
        order: [['export_container_id', 'DESC']]
      })
      if (!excon) {
        const queryStr = `select * from tbl_zhongtan_export_container where state = '1' and export_container_bl = ?
                          and (export_container_no is null or export_container_no = '') order by export_container_id limit 1`
        const outCon = await model.simpleSelect(queryStr, [billNo])
        if (outCon && outCon.length > 0) {
          excon = await tb_export_containers.findOne({
            where: {
              state: GLBConfig.ENABLE,
              export_container_id: outCon[0].export_container_id
            }
          })
        }
      }
      if (excon) {
        if (!excon.export_container_edi_depot_gate_out_date) {
          excon.export_container_get_depot_name = ediData.depot
          excon.export_container_no = containerNo
          excon.export_container_edi_depot_gate_out_date = ediDay
          await excon.save()
        }
        updated = true
      }

      const proexcon = await tb_export_proforma_containers.findOne({
        where: {
          state: GLBConfig.ENABLE,
          export_container_bl: billNo,
          export_container_no: containerNo
        },
        order: [['export_container_id', 'DESC']]
      })
      if (proexcon) {
        if (!proexcon.export_container_edi_depot_gate_out_date) {
          proexcon.export_container_get_depot_name = ediData.depot
          proexcon.export_container_no = containerNo
          proexcon.export_container_edi_depot_gate_out_date = ediDay
          await proexcon.save()
          try {
            await cal_demurrage_srv.calculationDemurrage2Shipment(proexcon.export_vessel_id, proexcon.export_container_bl, proexcon.export_container_no, '')
          } catch (e) {
            logger.error('EDI更新托单滞期费失败: ' + e.message)
          }
        }
        updated = true
      }
    } else {
      // 没有提单号时按箱号回查最近一个月的出口舱单
      let queryStr = `select * from tbl_zhongtan_export_container where state = '1' and export_container_no = ? and created_at > ? order by export_container_id DESC limit 1`
      const outCon = await model.simpleSelect(queryStr, [containerNo, moment().subtract(1, 'months').format('YYYY-MM-DD HH:mm:ss')])
      if (outCon && outCon.length > 0) {
        const excon = await tb_export_containers.findOne({
          where: {
            state: GLBConfig.ENABLE,
            export_container_id: outCon[0].export_container_id
          }
        })
        if (excon && !excon.export_container_edi_depot_gate_out_date) {
          excon.export_container_get_depot_name = ediData.depot
          excon.export_container_edi_depot_gate_out_date = ediDay
          await excon.save()
        }
        updated = true
      }

      queryStr = `select * from tbl_zhongtan_export_proforma_container where state = '1' and export_container_no = ? and created_at > ? order by export_container_id DESC limit 1`
      const outCon2 = await model.simpleSelect(queryStr, [containerNo, moment().subtract(1, 'months').format('YYYY-MM-DD HH:mm:ss')])
      if (outCon2 && outCon2.length > 0) {
        const proexcon = await tb_export_proforma_containers.findOne({
          where: {
            state: GLBConfig.ENABLE,
            export_container_id: outCon2[0].export_container_id
          }
        })
        if (proexcon && !proexcon.export_container_edi_depot_gate_out_date) {
          proexcon.export_container_get_depot_name = ediData.depot
          proexcon.export_container_edi_depot_gate_out_date = ediDay
          await proexcon.save()
          try {
            await cal_demurrage_srv.calculationDemurrage2Shipment(proexcon.export_vessel_id, proexcon.export_container_bl, proexcon.export_container_no, '')
          } catch (e) {
            logger.error('EDI更新托单滞期费失败: ' + e.message)
          }
        }
        updated = true
      }
    }
    if (!updated) {
      return {
        result: 'pending',
        reason: billNo ? REASON.BL_NOT_FOUND : REASON.CONTAINER_NOT_FOUND
      }
    }
    return { result: 'updated' }
  }
  return { result: 'skip', reason: '未知EDI类别:' + ediType }
}

const updateContainerEmptyStock = async (ediData) => {
  const isWharf = ediData.isWharf
  const ediType = ediData.ediType
  // 非这四类没有任何进出场日期可写，落进去只会产生一条只有箱号的空记录
  if (EMPTY_STOCK_TYPES.indexOf(ediType) < 0) {
    return
  }
  if (!ediData.ediDate || String(ediData.ediDate).length < 8) {
    return
  }
  const esc = {
    container_no: ediData.containerNo,
    container_owner: ediData.carrier,
    depot_name: ediData.depot,
    bill_no: ediData.billNo,
    is_wharf: ediData.isWharf
  }
  if (isWharf && isWharf === GLBConfig.ENABLE) {
    if (ediType === '34') {
      esc.gate_in_terminal_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
    } else if (ediType === '36') {
      esc.gate_out_terminal_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
    } else if (ediType === '44') {
      esc.discharge_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
    } else if (ediType === '46') {
      esc.loading_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
    }
  } else if (ediType === '34') {
    esc.gate_in_depot_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
  } else if (ediType === '36') {
    esc.gate_out_depot_date = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
  }
  await empty_stock_srv.uploadEmptyStockContainer(esc)
}

const updateShipmentList = async (ediData) => {
  if (!ediData.containerNo || !ediData.ediDate || String(ediData.ediDate).length < 8) {
    return
  }
  const ediDay = moment(String(ediData.ediDate).substring(0, 8), 'YYYYMMDD').format('YYYY-MM-DD')
  let sl
  if (ediData.billNo) {
    sl = await tb_shipment_list.findOne({
      where: {
        shipment_list_bill_no: ediData.billNo,
        shipment_list_container_no: ediData.containerNo,
        state: GLBConfig.ENABLE
      }
    })
  } else {
    sl = await tb_shipment_list.findOne({
      where: {
        shipment_list_container_no: ediData.containerNo,
        state: GLBConfig.ENABLE
      },
      order: [['shipment_list_id', 'DESC']]
    })
  }
  if (!sl) {
    return
  }
  const isWharf = ediData.isWharf
  const ediType = ediData.ediType
  if (isWharf && isWharf === GLBConfig.ENABLE) {
    if (ediType === '34') {
      if (sl.shipment_list_cntr_owner === 'COS' && !sl.shipment_list_loading_date) {
        sl.shipment_list_loading_date = ediDay
      }
    } else if (ediType === '44') {
      if (!sl.shipment_list_discharge_date) {
        sl.shipment_list_discharge_date = ediDay
      }
    } else if (ediType === '46') {
      if (sl.shipment_list_cntr_owner === 'OOL' && !sl.shipment_list_loading_date) {
        sl.shipment_list_loading_date = ediDay
      }
    }
  } else if (ediType === '34') {
    if (!sl.shipment_list_empty_return_date) {
      sl.shipment_list_empty_return_date = ediDay
    }
  } else if (ediType === '36') {
    if (!sl.shipment_list_depot_gate_out_date) {
      sl.shipment_list_depot_gate_out_date = ediDay
    }
  }
  await sl.save()
  try {
    await freight_srv.updateShipmentFreight(sl.shipment_list_id)
  } catch (e) {
    logger.error('EDI更新shipment费用失败: ' + e.message)
  }
}

// 处理单个附件：建档 → 归档 → 解析 → 逐事件写库 → 记审计
const processAttachment = async (ctx, attachment, ediDepots) => {
  const attachmentName = attachment.filename
  const content = attachment.content
  let task = await findTask(ctx.uid, attachmentName)
  if (task) {
    if (task.task_status === STATUS.OK) {
      return { status: 'skip', reason: '已成功处理过' }
    }
    if (task.task_status === STATUS.PROCESSING) {
      const age = Date.now() - new Date(task.updated_at || task.created_at).getTime()
      if (age < 30 * 60 * 1000) {
        return { status: 'busy', reason: '上一轮仍在处理' }
      }
    }
    if (Number(task.task_retry_count || 0) >= Number(EDI_CFG.maxRetry)) {
      return { status: 'fail', reason: '超过最大重试次数(' + EDI_CFG.maxRetry + ')' }
    }
    await updateTask(task, {
      task_status: STATUS.PROCESSING,
      task_message_id: ctx.messageId || '',
      task_send_from: ctx.from || '',
      task_send_subject: ctx.subject || '',
      task_receive_time: ctx.receiveTime || '',
      task_retry_count: Number(task.task_retry_count || 0) + 1
    })
  } else {
    task = await tb_email_task.create({
      task_mail_uid: ctx.uid,
      task_mail_uidvalidity: ctx.uidvalidity || 0,
      task_message_id: ctx.messageId || '',
      task_attachment_name: attachmentName,
      task_send_from: ctx.from || '',
      task_send_subject: ctx.subject || '',
      task_receive_time: ctx.receiveTime || '',
      task_depot_name: '',
      task_edi_type: '',
      task_status: STATUS.PROCESSING,
      task_error: '',
      task_event_total: 0,
      task_event_ok: 0,
      task_event_pending: 0,
      task_retry_count: 1
    })
  }

  const text = String(content.toString('utf8')).replace(/\r\n/g, '')
  writeArchive(ctx.uid, attachmentName, content)

  // 非 EDI 的附件（库存报表 xlsx/png、空壳通知信）只留档不再解析
  if (!/UNB\+|BGM\+/.test(text)) {
    await updateTask(task, {
      task_status: STATUS.IGNORE,
      task_error: '非EDI附件，已忽略',
      task_process_time: new Date()
    })
    return { status: 'ignore' }
  }

  const depot = matchDepot(ediDepots, ctx.from)
  if (!depot) {
    await updateTask(task, {
      task_status: STATUS.NO_DEPOT,
      task_error: '发件人未匹配到堆场: ' + ctx.from,
      task_process_time: new Date()
    })
    return { status: 'nodepot' }
  }

  let events = []
  try {
    events = parseEvents(depot, text)
  } catch (e) {
    await updateTask(task, {
      task_status: STATUS.FAIL,
      task_error: '解析异常: ' + e.message,
      task_process_time: new Date()
    })
    return { status: 'fail', reason: e.message }
  }

  const aCtx = Object.assign({}, ctx, {
    attachmentName: attachmentName,
    attachmentContent: text
  })

  let ok = 0
  let pending = 0
  let failed = 0
  let skipped = 0
  let firstType = ''

  for (let i = 0; i < events.length; i++) {
    const ediData = events[i]
    if (!firstType) {
      firstType = ediData.ediType
    }
    let result
    try {
      result = await updateContainerEdi(ediData, {})
    } catch (e) {
      result = { result: 'error', reason: e.message }
      logger.error('EDI更新箱信息失败(' + (ediData.containerNo || '') + '): ' + e.message)
    }
    if (result.result === 'updated' || result.result === 'exists') {
      ok++
    } else if (result.result === 'pending' || result.result === 'partial') {
      pending++
      await savePending(aCtx, ediData, result.reason)
    } else if (result.result === 'error') {
      failed++
    } else {
      skipped++
    }

    // 空箱库存反映堆场物理进出场事实，与发票箱/舱单是否匹配无关：
    // 11-28 重写曾把这段收紧到 updated/partial 之内，箱还没录入时库存就漏记，
    // 要等最长 24 小时的待匹配回填，超阈值放弃后永久缺失。
    // 这里恢复重写前的口径——报文解析成功即写，重复由 uploadEmptyStockContainer 幂等拦截。
    if (EMPTY_STOCK_TYPES.indexOf(ediData.ediType) >= 0) {
      try {
        await updateContainerEmptyStock(ediData)
      } catch (e) {
        logger.error('EDI更新空箱库存失败(' + (ediData.containerNo || '') + '): ' + e.message)
      }
    }

    // shipment 与审计仍跟随实际写入，避免未匹配事件污染
    if (result.result === 'updated' || result.result === 'partial') {
      try {
        await updateShipmentList(ediData)
      } catch (e) {
        logger.error('EDI更新shipment失败(' + (ediData.containerNo || '') + '): ' + e.message)
      }
      try {
        await saveAudit(aCtx, ediData)
      } catch (e) {
        logger.error('EDI审计记录写入失败: ' + e.message)
      }
    } else if (result.result === 'pending' || result.result === 'partial') {
      try {
        await saveAudit(aCtx, ediData)
      } catch (e) {
        logger.error('EDI审计记录写入失败: ' + e.message)
      }
    }
  }

  let taskStatus = STATUS.OK
  let taskError = ''
  if (failed > 0 && ok === 0 && pending === 0) {
    taskStatus = STATUS.FAIL
    taskError = '全部事件处理失败'
  } else if (pending > 0) {
    taskStatus = STATUS.PENDING
    taskError = '部分事件待匹配(' + pending + '/' + events.length + ')'
  } else if (ok === 0) {
    taskStatus = STATUS.IGNORE
    taskError = '未解析出可写入的箱事件(段数:' + events.length + ')'
  }

  await updateTask(task, {
    task_depot_name: depot.edi_depot_name || '',
    task_edi_type: firstType,
    task_status: taskStatus,
    task_error: taskError,
    task_event_total: events.length,
    task_event_ok: ok,
    task_event_pending: pending,
    task_process_time: new Date()
  })

  logger.info('EDI附件处理完成 uid=' + ctx.uid + ' 附件=' + attachmentName + ' 段数=' + events.length +
    ' 写入=' + ok + ' 待匹配=' + pending + ' 失败=' + failed + ' 跳过=' + skipped)

  return {
    status: taskStatus === STATUS.FAIL ? 'fail' : (taskStatus === STATUS.PENDING ? 'pending' : 'ok'),
    reason: taskError,
    ok: ok,
    pending: pending,
    failed: failed,
    skipped: skipped
  }
}

const handleMail = async (imap, uid, ediDepots, options) => {
  const stats = { ok: true, attachments: 0, okCount: 0, failCount: 0, pendingCount: 0, ignoreCount: 0, nodepotCount: 0, skipCount: 0 }
  let mail
  try {
    mail = await guarded(fetchMail(imap, uid), options && options.broken, EDI_CFG.fetchTimeout, '拉取邮件 uid=' + uid)
  } catch (e) {
    logger.error('EDI邮件拉取失败 uid=' + uid + ': ' + e.message)
    stats.ok = false
    stats.error = e.message
    return stats
  }

  const headers = mail.headers
  const from = headerText(headers, 'from')
  const subject = headerText(headers, 'subject')
  let receiveTime = ''
  try {
    const rawDate = headers ? headers.get('date') : null
    receiveTime = safeMoment(rawDate, 'YYYY-MM-DD HH:mm:ss')
  } catch (e) {
    receiveTime = ''
  }
  let sendTime = receiveTime
  try {
    const rawSend = headerText(headers, 'x-ms-exchange-crosstenant-originalarrivaltime')
    sendTime = safeMoment(rawSend, 'YYYY-MM-DD HH:mm:ss') || receiveTime
  } catch (e) {
    sendTime = receiveTime
  }
  const messageId = headerText(headers, 'message-id')

  const ctx = {
    uid: uid,
    uidvalidity: options && options.uidvalidity ? options.uidvalidity : 0,
    from: from,
    subject: subject,
    receiveTime: receiveTime,
    sendTime: sendTime,
    messageId: messageId
  }

  if (!mail.attachments || mail.attachments.length === 0) {
    // 没有附件的通知信，记一条忽略记录便于回溯
    try {
      let task = await findTask(uid, '(无附件)')
      if (!task) {
        await tb_email_task.create({
          task_mail_uid: uid,
          task_mail_uidvalidity: ctx.uidvalidity,
          task_message_id: messageId,
          task_attachment_name: '(无附件)',
          task_send_from: from,
          task_send_subject: subject,
          task_receive_time: receiveTime,
          task_status: STATUS.IGNORE,
          task_error: '没有附件',
          task_process_time: new Date()
        })
      }
    } catch (e) {
      logger.error('EDI无附件邮件记录失败: ' + e.message)
    }
    stats.ignoreCount++
    return stats
  }

  stats.attachments = mail.attachments.length
  for (let i = 0; i < mail.attachments.length; i++) {
    let result
    try {
      result = await processAttachment(ctx, mail.attachments[i], ediDepots)
    } catch (e) {
      logger.error('EDI附件处理异常 uid=' + uid + ': ' + e.message)
      result = { status: 'fail', reason: e.message }
    }
    if (result.status === 'ok') {
      stats.okCount++
    } else if (result.status === 'pending') {
      stats.pendingCount++
    } else if (result.status === 'ignore') {
      stats.ignoreCount++
    } else if (result.status === 'nodepot') {
      stats.nodepotCount++
    } else if (result.status === 'skip' || result.status === 'busy') {
      stats.skipCount++
    } else {
      stats.failCount++
      stats.ok = false
    }
  }
  return stats
}

// 主任务：UID 增量 + UNSEEN 兜底，成功后标记已读，失败留给下一轮
const readEdiMail = async (ediDepots, options) => {
  options = options || {}
  const mode = options.mode || 'normal'
  const markSeen = options.markSeen === undefined ? (mode === 'normal') : options.markSeen
  const startedAt = Date.now()
  const stats = {
    mode: mode,
    total: 0,
    mails: 0,
    attachments: 0,
    ok: 0,
    fail: 0,
    pending: 0,
    ignore: 0,
    nodepot: 0,
    skip: 0,
    cost: 0
  }
  let imap = null
  let aborted = false
  let watchdog = null
  // 整轮看门狗：真出现无法超时的挂起时，最迟在这里断连退出，保证运行锁能释放
  if (Number(EDI_CFG.runTimeout) > 0) {
    watchdog = setTimeout(() => {
      aborted = true
      logger.error('EDI读取整轮超时 ' + EDI_CFG.runTimeout + 'ms，强制断开邮箱连接并结束本轮')
      if (imap) {
        closeBox(imap)
      }
    }, Number(EDI_CFG.runTimeout))
    if (watchdog.unref) {
      watchdog.unref()
    }
  }
  try {
    const opened = await openBox(false)
    imap = opened.imap
    const broken = opened.broken
    const box = opened.box || {}
    const uidvalidity = Number(box.uidvalidity || 0)
    const uidnext = Number(box.uidnext || 0)

    let uids = []
    if (mode === 'replay') {
      // node-imap 对 "1,2,3" 这种 UID 集合支持不稳定，改用 min:max 范围再过滤
      if (options.uids && options.uids.length) {
        const wanted = options.uids.map(Number).filter(n => n > 0)
        const min = Math.min.apply(null, wanted)
        const max = Math.max.apply(null, wanted)
        const found = await guarded(searchUids(imap, [['UID', min + ':' + max]]), broken, EDI_CFG.cmdTimeout, '搜索邮件')
        uids = found.filter(uid => wanted.indexOf(Number(uid)) >= 0)
      } else {
        uids = await guarded(searchUids(imap, ['ALL']), broken, EDI_CFG.cmdTimeout, '搜索邮件')
      }
    } else {
      const cursor = await getCursor(EDI_CFG.mailbox)
      let lastUid = Number(cursor.cursor_last_uid || 0)
      const curUidValidity = Number(cursor.cursor_uidvalidity || 0)
      // 首次上线：游标直接落到当前最大 UID，避免把历史邮件当新邮件重放
      // （历史补数交给回放脚本，见 edi-audit 方案）
      // 注意：必须先判断"首次(0)"，再判断"UIDVALIDITY 变化"，否则首次行会被
      // 变化分支改写成 uidvalidity=真实值 + last_uid=0，导致从第一封开始全量重放
      if (curUidValidity === 0) {
        const all = await guarded(searchUids(imap, ['ALL']), broken, EDI_CFG.cmdTimeout, '搜索邮件')
        lastUid = all.length ? Number(all[all.length - 1]) : 0
        cursor.cursor_uidvalidity = uidvalidity
        cursor.cursor_last_uid = lastUid
        await cursor.save()
        logger.info('EDI首次运行，游标初始化到 UID=' + lastUid + '，历史邮件请用回放脚本处理')
      } else if (curUidValidity !== uidvalidity) {
        logger.warn('EDI邮箱 UIDVALIDITY 变化(' + curUidValidity + ' -> ' + uidvalidity + ')，游标归零全量扫描')
        cursor.cursor_uidvalidity = uidvalidity
        cursor.cursor_last_uid = 0
        await cursor.save()
        lastUid = 0
      }
      let incremental = []
      try {
        incremental = await guarded(searchUids(imap, [['UID', (lastUid + 1) + ':*']]), broken, EDI_CFG.cmdTimeout, '增量搜索')
      } catch (e) {
        logger.error('EDI增量搜索失败，退化为UNSEEN: ' + e.message)
      }
      // UNSEEN 兜底：包揽"上轮处理失败"和"被别的会话抢先标已读"的漏读邮件
      const unseen = await guarded(searchUids(imap, ['UNSEEN']), broken, EDI_CFG.cmdTimeout, '搜索未读邮件')
      const merged = []
      incremental.forEach(uid => {
        const n = Number(uid)
        // UID range "n:*" 在没有新邮件时会返回最后一封，用 > lastUid 兜住
        if (n > lastUid && (!uidnext || n <= uidnext)) {
          merged.push(n)
        }
      })
      unseen.forEach(uid => {
        if (Number(uid) > 0) {
          merged.push(Number(uid))
        }
      })
      uids = merged
    }

    // 去重、升序、限制单轮上限
    uids = Array.from(new Set(uids.map(uid => Number(uid)))).sort((a, b) => a - b).slice(0, Number(EDI_CFG.maxPerRun))
    stats.total = uids.length
    if (!uids.length) {
      stats.cost = Date.now() - startedAt
      // 没有新邮件也要刷新 last_run_time，否则监控看不出任务还活着
      if (mode === 'normal') {
        try {
          const cursor = await getCursor(EDI_CFG.mailbox)
          cursor.cursor_uidvalidity = uidvalidity
          cursor.cursor_last_run_time = new Date()
          await cursor.save()
        } catch (e) {
          logger.error('EDI游标更新失败: ' + e.message)
        }
      }
      logger.info('EDI读取完成 read=0 (没有新邮件) cost=' + stats.cost + 'ms')
      return stats
    }

    let lastOkUid = 0
    for (let i = 0; i < uids.length; i++) {
      if (aborted) {
        logger.error('EDI读取已超时中止，剩余 ' + (uids.length - i) + ' 封留待下一轮')
        stats.aborted = true
        break
      }
      const uid = uids[i]
      const result = await handleMail(imap, uid, ediDepots, { uidvalidity: uidvalidity, broken: broken })
      stats.mails++
      stats.attachments += result.attachments || 0
      stats.ok += result.okCount || 0
      stats.pending += result.pendingCount || 0
      stats.ignore += result.ignoreCount || 0
      stats.nodepot += result.nodepotCount || 0
      stats.skip += result.skipCount || 0
      if (result.ok) {
        lastOkUid = uid
        if (markSeen) {
          try {
            await guarded(new Promise(resolve => {
              imap.addFlags([uid], ['\\Seen'], () => resolve())
            }), broken, EDI_CFG.cmdTimeout, '标记已读 uid=' + uid)
          } catch (e) {
            logger.error('EDI标记已读失败 uid=' + uid + ': ' + e.message)
          }
        }
      } else {
        stats.fail++
      }
    }

    if (mode === 'normal') {
      try {
        const cursor = await getCursor(EDI_CFG.mailbox)
        if (lastOkUid > Number(cursor.cursor_last_uid || 0)) {
          cursor.cursor_last_uid = lastOkUid
        }
        cursor.cursor_uidvalidity = uidvalidity
        cursor.cursor_last_run_time = new Date()
        await cursor.save()
      } catch (e) {
        logger.error('EDI游标更新失败: ' + e.message)
      }
    }

    stats.cost = Date.now() - startedAt
    logger.info('EDI读取完成 read=' + stats.total + ' mail=' + stats.mails + ' attach=' + stats.attachments +
      ' ok=' + stats.ok + ' pending=' + stats.pending + ' fail=' + stats.fail +
      ' ignore=' + stats.ignore + ' nodepot=' + stats.nodepot + ' skip=' + stats.skip + ' cost=' + stats.cost + 'ms')
    return stats
  } catch (e) {
    stats.cost = Date.now() - startedAt
    // 带上 error 标记：调用方据此区分"本轮整体失败"和"真的没有新邮件"
    stats.error = (e && e.message) || '未知错误'
    logger.error('EDI读取任务失败: ' + stats.error)
    return stats
  } finally {
    if (watchdog) {
      clearTimeout(watchdog)
      watchdog = null
    }
    if (imap) {
      closeBox(imap)
    }
  }
}

// 待匹配池回填：舱单/托单录入后，把之前无处可落的 EDI 补进去
const readEdiPending = async (limit) => {
  const stats = { total: 0, resolved: 0, retried: 0, gaveUp: 0 }
  let rows = []
  try {
    rows = await tb_edi_pending.findAll({
      where: {
        state: GLBConfig.ENABLE,
        status: '0'
      },
      order: [['edi_pending_id', 'ASC']],
      limit: Number(limit || EDI_CFG.pendingPerRun)
    })
  } catch (e) {
    logger.error('EDI待匹配池查询失败: ' + e.message)
    return stats
  }
  if (!rows || !rows.length) {
    return stats
  }
  stats.total = rows.length
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const ediData = {
      depot: row.pending_depot_name,
      isWharf: row.pending_is_wharf,
      ediType: row.pending_edi_type,
      carrier: row.pending_carrier,
      billNo: row.pending_bl,
      containerNo: row.pending_container_no,
      ediDate: row.pending_edi_date
    }
    let result
    try {
      result = await updateContainerEdi(ediData, { force: true })
    } catch (e) {
      result = { result: 'error', reason: e.message }
    }
    const retryCount = Number(row.retry_count || 0)
    if (result.result === 'updated' || result.result === 'exists') {
      try {
        await updateContainerEmptyStock(ediData)
      } catch (e) {
        logger.error('EDI待匹配回填空箱库存失败: ' + e.message)
      }
      try {
        await updateShipmentList(ediData)
      } catch (e) {
        logger.error('EDI待匹配回填shipment失败: ' + e.message)
      }
      row.status = '1'
      row.resolved_at = new Date()
      row.last_try_time = new Date()
      row.retry_count = retryCount + 1
      await row.save()
      stats.resolved++
    } else {
      row.retry_count = retryCount + 1
      row.last_try_time = new Date()
      if (row.retry_count >= Number(EDI_CFG.pendingMaxRetry || 288)) {
        row.status = '2'
        stats.gaveUp++
      } else {
        stats.retried++
      }
      if (result.reason) {
        logger.info('EDI待匹配未命中 箱=' + ediData.containerNo + ' 原因=' + result.reason)
      }
      await row.save()
    }
  }
  logger.info('EDI待匹配回填完成 total=' + stats.total + ' resolved=' + stats.resolved +
    ' retried=' + stats.retried + ' gaveUp=' + stats.gaveUp)
  return stats
}

module.exports = {
  readEdiMail: readEdiMail,
  readEdiPending: readEdiPending,
  _internal: { parseEvents: parseEvents, matchDepot: matchDepot, splitSegments: splitSegments, updateContainerEdi: updateContainerEdi, updateContainerEmptyStock: updateContainerEmptyStock, processAttachment: processAttachment, fetchMail: fetchMail, openBox: openBox, closeBox: closeBox, searchUids: searchUids }
}
