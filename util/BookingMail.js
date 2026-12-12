const path = require('path')
const fs = require('fs')
const Imap = require('imap')
const MailParser = require('mailparser').MailParser
const config = require('../app/config')
const model = require('../app/model')
const GLBConfig = require('../util/GLBConfig')
const bookingLoad = require('../services/zhongtan/export/BookingLoadServer')
const logger = require('../app/logger').createLogger(__filename)

const tb_container_size = model.zhongtan_container_size

// 读取参数
// 老实现用模块级 imap 单例：读到邮件时直接 resolve 不 end()，连接长期挂着；
// 每轮又重复 imap.on('error') 且从不摘除，一次错误会被所有历史监听器各打一遍；
// imap.state != 'authenticated' 的重连判断在连接被静默断开后不可靠，
// 结果是每 10 分钟硬连一次、反复 Timed out while authenticating，日志天天三百多行。
// 现在改为每轮独立建连、三个出口（成功/出错/超时）都必须 settle、finally 里必关连接。
const BOOKING_CFG = Object.assign({
  openTimeout: 60000, // 建连 + 登录 + 打开收件箱
  cmdTimeout: 60000, // 单条 IMAP 命令（search / setFlags）
  fetchTimeout: 180000, // 本轮邮件拉取与附件落盘
  fromWhitelist: ['please-no-reply-iris-4@coscon.com', 'please-no-reply-iris-4@oocl.com']
}, config.bookingMail || {})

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

// 每轮独立连接：ready 之后挂 broken，连接被掐断时让正在 await 的命令立刻失败
const openBox = () => new Promise((resolve, reject) => {
  const imap = new Imap({
    user: config.mailConfig.auth.user,
    password: config.mailConfig.auth.pass,
    host: config.mailConfig.auth.host,
    port: 993,
    tls: true,
    connTimeout: BOOKING_CFG.openTimeout,
    authTimeout: BOOKING_CFG.openTimeout
  })
  let settled = false
  let timer = null
  let rejectBroken = null
  const broken = new Promise((resolveBroken, rejectBrokenFn) => {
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
  timer = setTimeout(() => fail(new Error('打开Booking邮箱超时 ' + BOOKING_CFG.openTimeout + 'ms')), BOOKING_CFG.openTimeout)
  if (timer.unref) {
    timer.unref()
  }
  imap.once('ready', () => {
    imap.on('error', err => {
      logger.error('Booking IMAP连接异常: ' + (err && err.message))
      if (settled && rejectBroken) {
        rejectBroken(err || new Error('IMAP连接异常'))
      }
    })
    imap.once('end', () => {
      if (settled && rejectBroken) {
        rejectBroken(new Error('IMAP连接已断开'))
      }
    })
    imap.openBox('INBOX', false, (err, box) => {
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

const searchNew = imap => new Promise((resolve, reject) => {
  imap.search(['NEW'], (err, results) => {
    if (err) {
      return reject(err)
    }
    resolve(results || [])
  })
})

const setSeen = (imap, uids) => new Promise((resolve, reject) => {
  imap.setFlags(uids, ['\\Seen'], err => {
    if (err) {
      return reject(err)
    }
    resolve()
  })
})

const isWantedFrom = fromText => {
  let from = String(fromText || '').toLowerCase()
  // 有的发件人会带显示名，取尖括号内的地址再比
  const matched = from.match(/<([^>]+)>/)
  if (matched) {
    from = matched[1]
  }
  from = from.trim()
  return BOOKING_CFG.fromWhitelist.some(item => from.indexOf(String(item).toLowerCase()) >= 0)
}

const filesDir = () => {
  const dir = path.join(process.cwd(), config.fileSys.filesDir)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return dir
}

// 把本轮邮件的附件落盘，全部写完之后再返回；
// 老实现在 pipe 之后立刻 release()，大附件可能被截断
const fetchAttachments = (imap, uids) => new Promise((resolve, reject) => {
  const attachments = []
  const writes = []
  let finished = false

  const done = err => {
    if (finished) {
      return
    }
    finished = true
    Promise.all(writes).then(() => {
      if (err) {
        return reject(err)
      }
      resolve(attachments)
    })
  }

  let fetcher = null
  try {
    fetcher = imap.fetch(uids, { bodies: '' })
  } catch (e) {
    return reject(e)
  }
  if (!fetcher) {
    return reject(new Error('邮件拉取未返回结果'))
  }

  fetcher.on('message', msg => {
    const parser = new MailParser()
    let wanted = false
    let from = ''
    let subject = ''
    msg.on('body', stream => {
      stream.pipe(parser)
    })
    parser.on('headers', headers => {
      const fromHeader = headers.get('from')
      from = fromHeader ? (fromHeader.text || '') : ''
      subject = headers.get('subject') || ''
      wanted = isWantedFrom(from)
    })
    parser.on('error', err => {
      logger.error('Booking邮件解析失败: ' + (err && err.message))
    })
    parser.on('data', data => {
      if (!wanted || data.type !== 'attachment' || !data.filename) {
        return
      }
      let filePath = path.join(filesDir(), String(data.filename).replace(/[\\/]/g, '_'))
      writes.push(new Promise(resolveWrite => {
        const writeStream = fs.createWriteStream(filePath)
        writeStream.on('finish', () => {
          try {
            data.release()
          } catch (e) {
            // ignore
          }
          attachments.push({
            from: from,
            subject: subject,
            filename: data.filename,
            filePath: filePath
          })
          resolveWrite()
        })
        writeStream.on('error', err => {
          logger.error('Booking附件写入失败: ' + filePath + ' ' + (err && err.message))
          try {
            data.release()
          } catch (e) {
            // ignore
          }
          resolveWrite()
        })
        data.content.pipe(writeStream)
      }))
    })
  })
  fetcher.once('error', err => done(err || new Error('邮件拉取失败')))
  fetcher.once('end', () => done())
})

const importAttachment = async item => {
  try {
    const sizeConfig = await tb_container_size.findAll({
      where: {
        state: GLBConfig.ENABLE
      }
    })
    logger.info('读取到Booking邮件 ' + item.from + ', ' + item.subject + ', ' + item.filename)
    await bookingLoad.importBookingPdf(item.filePath, sizeConfig)
  } catch (err) {
    logger.error('Booking附件导入失败: ' + item.filename + ' ' + (err && err.message))
  }
}

const readBookingMail = async () => {
  logger.info('开始读取Booking邮件')
  let conn = null
  let attachments = []
  try {
    conn = await openBox()
    const uids = await withTimeout(searchNew(conn.imap), BOOKING_CFG.cmdTimeout, '搜索Booking新邮件')
    if (!uids.length) {
      logger.info('本轮没有新的Booking邮件')
      return
    }
    await withTimeout(setSeen(conn.imap, uids), BOOKING_CFG.cmdTimeout, '标记Booking邮件已读')
    attachments = await withTimeout(fetchAttachments(conn.imap, uids), BOOKING_CFG.fetchTimeout, '拉取Booking邮件附件')
  } catch (err) {
    logger.error('Booking邮件读取失败: ' + (err && err.message))
    return
  } finally {
    if (conn) {
      closeBox(conn.imap)
    }
  }
  // 连接已关闭，后续落库较慢也不占用 IMAP 会话
  for (let item of attachments) {
    await importAttachment(item)
  }
}

module.exports = {
  readBookingMail: readBookingMail
}