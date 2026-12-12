const model = require('../app/model')
const moment = require('moment')
const GLBConfig = require('../util/GLBConfig')
const ediMail = require('../util/EdiMail')
const bookingMail = require('../util/BookingMail')
const Mail = require('../util/Mail')
const config = require('../app/config')
const logger = require('../app/logger').createLogger(__filename)

const cal_config_srv = require('../services/zhongtan/equipment/OverdueCalculationConfigServer')
const empty_stock_srv = require('../services/zhongtan/equipment/EmptyStockManagementServer')
const customer_srv = require('../services/zhongtan/configuration/CustomerServer')


const tb_container = model.zhongtan_invoice_containers
const tb_fixed_deposit = model.zhongtan_customer_fixed_deposit
const tb_fee_data = model.zhongtan_export_fee_data
const tb_shipment_fee = model.zhongtan_export_shipment_fee
const tb_edi_depot = model.zhongtan_edi_depot


const resetDemurrageReceiptSeq = async () => {
  try{
    // 超期费Receipt NO Seq
    let queryStr = `UPDATE seqmysql SET currentValue = 0 WHERE seqname IN ('COSCOEquipmentReceiptSeq', 'OOCLEquipmentReceiptSeq');`
    let replacements = []
    await model.simpleUpdate(queryStr, replacements)

    // 箱损Receipt No
    queryStr = `UPDATE seqmysql SET currentValue = 0 WHERE seqname IN ('COSCOMNRReceiptSeq', 'OOCLMNRReceiptSeq');`
    replacements = []
    await model.simpleUpdate(queryStr, replacements)
  } finally {
    // continue regardless of error
  }
}

const calculationCurrentOverdueDays = async () => {
  let startedAt = Date.now()
  let stats = { customers: 0, containers: 0, errors: 0, actions: {}, rules: {} }
  try{
    // 黑名单是客户维度属性，因此任务改为“按客户”驱动。
    // 原实现按箱驱动，只要某个箱被前置条件排除就永远不会再判该客户，导致三类漏判：
    //  a. 已开票且已出收据、但余额未结清的箱（最典型的漏网场景）
    //  b. 免箱天算不出来（货种/目的港/船司/vessel ata 缺失）或 diff_days = -1 的箱
    //  c. 名下没有箱、只有未收据修箱费或异常票的客户，以及需要解除黑名单的客户
    let customerQueryStr = `
      SELECT DISTINCT invoice_containers_customer_id AS user_id FROM tbl_zhongtan_invoice_containers
      WHERE state = '1' AND invoice_containers_customer_id IS NOT NULL AND invoice_containers_customer_id <> ''
        AND (invoice_containers_empty_return_invoice_date IS NULL
          OR invoice_containers_empty_return_receipt_date IS NULL
          OR (invoice_containers_actually_return_overdue_amount + 0) > ((invoice_containers_empty_return_overdue_amount_receipt + 0) + (IFNULL(invoice_containers_empty_return_overdue_deduction, '') + 0))
          OR (invoice_containers_current_overdue_days + 0) > 0
          OR (invoice_containers_empty_return_overdue_days + 0) > 0)
      UNION
      SELECT DISTINCT mnr_ledger_corresponding_payer_id AS user_id FROM tbl_zhongtan_container_mnr_ledger
      WHERE state = '1' AND mnr_ledger_invoice_no IS NOT NULL AND mnr_ledger_receipt_no IS NULL
        AND mnr_ledger_corresponding_payer_id IS NOT NULL AND mnr_ledger_corresponding_payer_id <> ''
      UNION
      SELECT DISTINCT unusual_invoice_party AS user_id FROM tbl_zhongtan_unusual_invoice
      WHERE state = '1' AND unusual_invoice_no IS NOT NULL AND unusual_receipt_no IS NULL
        AND unusual_invoice_party IS NOT NULL AND unusual_invoice_party <> ''
      UNION
      SELECT user_id FROM tbl_common_user WHERE state = '1' AND user_blacklist = '1'
    `
    let customers = await model.simpleSelect(customerQueryStr, [])
    customers = customers || []

    let containerQueryStr = `SELECT a.*, b.invoice_vessel_name, b.invoice_vessel_voyage, b.invoice_vessel_ata, b.invoice_vessel_atd, b.invoice_vessel_eta, c.invoice_masterbi_id, c.invoice_masterbi_cargo_type, c.invoice_masterbi_destination, c.invoice_masterbi_carrier, d.user_name AS invoice_masterbi_deposit_party
    from tbl_zhongtan_invoice_containers a LEFT JOIN tbl_zhongtan_invoice_vessel b ON a.invoice_vessel_id = b.invoice_vessel_id AND b.state = '1' 
    LEFT JOIN tbl_zhongtan_invoice_masterbl c ON a.invoice_containers_bl = c.invoice_masterbi_bl AND c.state = '1' AND c.invoice_vessel_id = a.invoice_vessel_id 
    LEFT JOIN tbl_common_user d ON c.invoice_masterbi_customer_id = d.user_id
    WHERE a.state = '1' AND a.invoice_containers_customer_id = ? 
      AND (a.invoice_containers_empty_return_invoice_date IS NULL
        OR a.invoice_containers_empty_return_receipt_date IS NULL
        OR (a.invoice_containers_actually_return_overdue_amount + 0) > ((a.invoice_containers_empty_return_overdue_amount_receipt + 0) + (IFNULL(a.invoice_containers_empty_return_overdue_deduction, '') + 0))
        OR (a.invoice_containers_current_overdue_days + 0) > 0
        OR (a.invoice_containers_empty_return_overdue_days + 0) > 0) `

    for(let customer of customers) {
      let user_id = customer.user_id
      if(!user_id) continue
      stats.customers++
      try {
        let rows = await model.simpleSelect(containerQueryStr, [user_id])
        rows = rows || []
        for(let d of rows) {
          let free_days = 0
          if(d.invoice_containers_empty_return_overdue_free_days) {
            free_days = d.invoice_containers_empty_return_overdue_free_days
          } else if(d.invoice_masterbi_cargo_type && d.invoice_masterbi_destination && d.invoice_masterbi_carrier){
            free_days = await cal_config_srv.queryContainerFreeDays(d.invoice_masterbi_cargo_type, d.invoice_masterbi_destination.substring(0, 2), d.invoice_masterbi_carrier, d.invoice_containers_size, d.invoice_vessel_ata)
          }
          if(free_days > 0) {
            let discharge_date = d.invoice_vessel_ata
            if(d.invoice_containers_edi_discharge_date) {
              discharge_date = d.invoice_containers_edi_discharge_date
            }
            // 已还箱：EDI 邮件写入或计算页人工录入的还箱日均作为计价基准；
            // 完全没有还箱日的箱按“到今天”重算（规则②据此判断是否超 30 天）。
            let hasReturn = !!d.invoice_containers_actually_return_date
            let return_date = hasReturn ? d.invoice_containers_actually_return_date : moment().format('DD/MM/YYYY')
            let cal_result = await cal_config_srv.demurrageCalculation(free_days, discharge_date, return_date, d.invoice_masterbi_cargo_type, d.invoice_masterbi_destination.substring(0, 2), d.invoice_masterbi_carrier, d.invoice_containers_size, d.invoice_vessel_ata)
            if(cal_result.diff_days !== -1) {
              let overdue_con = await tb_container.findOne({'where': {'invoice_containers_id': d.invoice_containers_id}})
              if(overdue_con) {
                overdue_con.invoice_containers_current_overdue_days = cal_result.overdue_days
                // 已还箱未开票的判断重新计算后超期费是否一致,不一致则更新
                if(d.invoice_containers_edi_discharge_date 
                    && hasReturn
                    && !d.invoice_containers_empty_return_invoice_date
                    && !d.invoice_containers_empty_return_receipt_date) {
                      if(cal_result.overdue_amount && overdue_con.invoice_containers_actually_return_overdue_amount && String(cal_result.overdue_amount) !== String(overdue_con.invoice_containers_actually_return_overdue_amount)) {
                        overdue_con.invoice_containers_recalculate_before = overdue_con.invoice_containers_actually_return_overdue_amount
                        overdue_con.invoice_containers_actually_return_overdue_amount = cal_result.overdue_amount
                        overdue_con.invoice_containers_empty_return_overdue_amount = cal_result.overdue_amount
                      }
                }
                await overdue_con.save()
                stats.containers++
              }
            } 
          }
        }
        // 每个客户只判定一次，取代原来每个箱都跑一遍客户级判定（11 万级重复查询是任务慢的主因）
        let ret = await customer_srv.importDemurrageCheck(user_id)
        if (ret && ret.action) {
          stats.actions[ret.action] = (stats.actions[ret.action] || 0) + 1
          let ruleName = customer_srv.getBlacklistRuleName(ret.reasonCode)
          if (ruleName) stats.rules[ruleName] = (stats.rules[ruleName] || 0) + 1
        }
      } catch(error) {
        stats.errors++
        logger.error('calculationCurrentOverdueDays customer ' + user_id + ' : ' + error.stack)
      }
    }
  } finally {
    stats.elapsed_ms = Date.now() - startedAt
    logger.info('calculationCurrentOverdueDays finished ' + JSON.stringify(stats))
  }
}

const expireFixedDepositCheck = async () => {
  try{
    let queryStr = `SELECT * FROM tbl_zhongtan_customer_fixed_deposit WHERE state = '1' AND deposit_work_state = 'W' AND deposit_expire_date <= ?`
    let replacements = [moment().subtract(1, 'days').format('YYYY-MM-DD')]
    let rows = await model.simpleSelect(queryStr, replacements)
    for(let d of rows) {
      await tb_fixed_deposit.update({'deposit_work_state': 'E'}, {'where': {'fixed_deposit_id': d.fixed_deposit_id}})
    }
  } finally {
    // continue regardless of error
  }
}

const importEmptyStockContainer = async () => {
  let start_date = moment().subtract(1, 'days').format('YYYY-MM-DD') + ' 00:00:00'
  let end_date = moment().format('YYYY-MM-DD') + ' 00:00:00'
  // 导入进口数据到EMPTY STOCK
  let queryStr = `SELECT invoice_containers_bl, invoice_containers_no, invoice_containers_size, invoice_containers_edi_discharge_date, invoice_containers_gate_out_terminal_date, invoice_containers_actually_return_date, invoice_containers_depot_name 
                  FROM tbl_zhongtan_invoice_containers WHERE state = ? `
  let replacements = [GLBConfig.ENABLE]
  if(start_date) {
    queryStr = queryStr + ` AND created_at >= ? `
    replacements.push(start_date)
  }
  if(end_date) {
    queryStr = queryStr + ` AND created_at < ? `
    replacements.push(end_date)
  }
  queryStr = queryStr + ` ORDER BY invoice_containers_id `
  let import_rows = await model.simpleSelect(queryStr, replacements)
  if(import_rows && import_rows.length > 0) {
    for(let ir of import_rows) {
      let esc = {
        container_no: ir.invoice_containers_no,
        size_type: ir.invoice_containers_size,
        container_owner: (ir.invoice_containers_bl && ir.invoice_containers_bl.indexOf('COS') >= 0) ? 'COSCO' : 'OOCL',
        bill_no: ir.invoice_containers_bl,
        depot_name: ir.invoice_containers_depot_name
      }
      if(ir.invoice_containers_edi_discharge_date) {
        esc.discharge_date = moment(ir.invoice_containers_edi_discharge_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      if(ir.invoice_containers_gate_out_terminal_date) {
        esc.gate_out_terminal_date = moment(ir.invoice_containers_gate_out_terminal_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      if(ir.invoice_containers_actually_return_date) {
        esc.gate_in_depot_date = moment(ir.invoice_containers_actually_return_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      await empty_stock_srv.importEmptyStockContainer('I', esc)
    }
  }
  // 导入出口数据到EMPTY STOCK
  queryStr = `SELECT export_container_bl, export_container_no, export_container_size_type, export_container_get_depot_name, export_container_edi_depot_gate_out_date, export_container_edi_wharf_gate_in_date, export_container_edi_loading_date 
              FROM tbl_zhongtan_export_proforma_container WHERE state = ? `
  replacements = [GLBConfig.ENABLE]
  if(start_date) {
    queryStr = queryStr + ` AND created_at >= ? `
    replacements.push(start_date)
  }
  if(end_date) {
    queryStr = queryStr + ` AND created_at < ? `
    replacements.push(end_date)
  }
  queryStr = queryStr + ` ORDER BY export_container_id `
  let export_rows = await model.simpleSelect(queryStr, replacements)
  if(export_rows && export_rows.length > 0) {
    for(let er of export_rows) {
      let esc = {
        container_no: er.export_container_no,
        size_type: er.export_container_size_type,
        container_owner: (er.export_container_bl && er.export_container_bl.indexOf('COS') >= 0) ? 'COSCO' : 'OOCL',
        bill_no: er.export_container_bl,
        depot_name: er.export_container_get_depot_name
      }
      if(er.export_container_edi_depot_gate_out_date) {
        esc.gate_out_depot_date = moment(er.export_container_edi_depot_gate_out_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      if(er.export_container_edi_wharf_gate_in_date) {
        esc.gate_in_terminal_date = moment(er.export_container_edi_wharf_gate_in_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      if(er.export_container_edi_loading_date) {
        esc.loading_date = moment(er.export_container_edi_loading_date, 'DD/MM/YYYY').format('YYYY-MM-DD')
      }
      await empty_stock_srv.importEmptyStockContainer('E', esc)
    }
  }
}


const resetPaymentAdviceNo = async () => {
  try{
    // Payment advice No. Seq
    let queryStr = `UPDATE seqmysql SET currentValue = 0 WHERE seqname = 'PaymentAdviceSeq';`
    let replacements = []
    await model.simpleUpdate(queryStr, replacements)
  } finally {
    // continue regardless of error
  }
}

const calculationExportShipmentFee = async () => {
  // 查询ETD超过14天的单子
  let etd_deadline = moment().subtract(14, 'days').format('YYYY-MM-DD')
  let queryStr = `SELECT * FROM tbl_zhongtan_export_proforma_masterbl m WHERE state = '1' AND bk_cancellation_status = '0' AND EXISTS (
    SELECT export_masterbl_id FROM tbl_zhongtan_export_shipment_fee WHERE state = '1' AND shipment_fee_type = 'R' AND export_masterbl_id = m.export_masterbl_id GROUP BY export_masterbl_id HAVING COUNT(if(shipment_fee_status = 'RE', 1, null)) = 0) 
    AND export_vessel_id IN (SELECT export_vessel_id FROM tbl_zhongtan_export_proforma_vessel WHERE state = '1' AND export_vessel_etd IS NOT NULL AND STR_TO_DATE(export_vessel_etd, "%d/%m/%Y") < ?)`
  let replacements = [etd_deadline]
  let unreceipt_rows = await model.simpleSelect(queryStr, replacements)
  let cal_rows = []
  if(unreceipt_rows) {
    for(let ur of unreceipt_rows) {
      cal_rows.push(ur)
    }
  }
  queryStr = `SELECT * FROM tbl_zhongtan_export_proforma_masterbl m WHERE state = '1' AND bk_cancellation_status = '0' 
    AND NOT EXISTS (SELECT export_masterbl_id FROM tbl_zhongtan_export_shipment_fee f WHERE f.state = '1' AND f.shipment_fee_type = 'R' AND f.export_masterbl_id = export_masterbl_id) AND export_vessel_id IN (SELECT export_vessel_id FROM tbl_zhongtan_export_proforma_vessel WHERE state = '1' 
    AND export_vessel_etd IS NOT NULL AND STR_TO_DATE(export_vessel_etd, "%d/%m/%Y") < ?)`
  replacements = [etd_deadline]
  let nofee_rows = await model.simpleSelect(queryStr, replacements)
  if(nofee_rows) {
    for(let nf of nofee_rows) {
      cal_rows.push(nf)
    }
  }
  if(cal_rows && cal_rows.length > 0) {
    let lf = await tb_fee_data.findOne({
      where: {
        fee_data_code: 'LPF',
        fee_data_type: 'BL',
        fee_data_receivable: GLBConfig.ENABLE,
        state: GLBConfig.ENABLE
      }
    })
    if(lf && lf.fee_data_receivable_amount) {
      for(let cr of cal_rows) {
        queryStr = `SELECT shipment_fee_id FROM tbl_zhongtan_export_shipment_fee WHERE state = '1' AND shipment_fee_type = 'R' AND fee_data_code = 'LPF' AND export_masterbl_id = ?`
        replacements = [cr.export_masterbl_id]
        let lpf_rows = await model.simpleSelect(queryStr, replacements)
        if(!lpf_rows || lpf_rows.length <= 0) {
          await tb_shipment_fee.create({
            export_masterbl_id: cr.export_masterbl_id,
            fee_data_code: lf.fee_data_code,
            fee_data_fixed: lf.fee_data_receivable_fixed,
            shipment_fee_supplement: '0',
            shipment_fee_type: 'R',
            shipment_fee_amount: lf.fee_data_receivable_amount,
            shipment_fee_fixed_amount: lf.fee_data_receivable_fixed && lf.fee_data_receivable_fixed === '1' ? lf.fee_data_receivable_amount: '',
            shipment_fee_currency: lf.shipment_fee_currency ? lf.shipment_fee_currency : 'USD',
            shipment_fee_status: 'SA',
            shipment_fee_save_at: new Date()
          })
        }
      }
    }
  }
}

// EDI 读取：上一轮没跑完就跳过本轮，避免两个会话抢同一批邮件（这是漏读的诱因之一）
// 注意：这是进程内锁，一旦某一轮的 await 卡死（邮件服务器静默断连），
// 原来只有重启进程才能恢复，会出现"整天不打日志、每5分钟一条跳过"的静默停摆
let ediRunning = false
let ediRunningSince = 0
let ediLastDoneAt = 0
let ediRunSeq = 0
let ediZeroReadCount = 0
let ediStaleAlerted = false

// 锁兜底：超过整轮上限还没结束就判定卡死，强制作废锁交给下一轮重来
const EDI_RUN_TIMEOUT = Number((config.ediMail && config.ediMail.runTimeout) || 900000)
// 超过这个时长没完成任何一轮，说明已经停摆，发告警
const EDI_STALE_LIMIT = Number((config.ediMail && config.ediMail.staleLimit) || 1800000)
// 整轮上限之外的宽限期：留给 readEdiMail 自己的看门狗先收尾
const EDI_RUN_GRACE = Number((config.ediMail && config.ediMail.runGrace) || 300000)

const sendEdiAlert = async (subject, text) => {
  try {
    // 收件人优先取 config.ediMail.reportTo；没配就退到 EDI/堆存单外发一直在用的密送邮箱，
    // 不再出现"配了告警但没人收到"的情况
    const reportTo = (config.ediMail && config.ediMail.reportTo) || GLBConfig.EDI_EMAIL_BLIND_CARBON_COPY || ''
    if (!reportTo) {
      return
    }
    // 这个邮箱平时会收到大量 EDI 抄送，标题加前缀便于过滤出告警
    await Mail.sendMail(reportTo, '【EDI告警】' + subject, text)
  } catch (e) {
    logger.error('EDI告警邮件发送失败: ' + (e && e.message))
  }
}

// 待匹配池回填：码头 EDI 早于舱单/托单到达的数据，录入后自动补
// 默认随主任务每轮接力执行，不需要在生产 config 里单独注册定时任务
let ediPendingRunning = false
const runEdiPending = async () => {
  if (ediPendingRunning) {
    logger.warn('EDI待匹配池回填上一轮尚未结束，跳过本轮')
    return
  }
  ediPendingRunning = true
  try {
    const stats = await ediMail.readEdiPending()
    if (stats && stats.total > 0) {
      logger.info('EDI待匹配池回填：处理 ' + stats.total + ' 条，成功 ' + stats.resolved + '，待重试 ' + stats.retried + '，放弃 ' + stats.gaveUp)
    }
  } catch (error) {
    logger.error('EDI待匹配池回填失败: ' + (error && error.message))
  } finally {
    ediPendingRunning = false
  }
}

// 保留独立入口：如需把回填拆成单独任务，在 config 里注册 readEdiPendingSchedule 即可
const readEdiPendingSchedule = async () => {
  await runEdiPending()
}

const readEdiMailSchedule = async () => {
  const now = Date.now()
  if (ediRunning) {
    const runningMs = now - ediRunningSince
    if (runningMs > EDI_RUN_TIMEOUT + EDI_RUN_GRACE) {
      // 超过整轮上限 5 分钟仍未结束：判定为卡死（readEdiMail 自身看门狗也失效），
      // 强制作废锁，让本轮重新开始；不再需要人工重启进程
      logger.error('EDI读取已卡死 ' + Math.round(runningMs / 60000) + ' 分钟，强制释放运行锁')
      await sendEdiAlert(
        'EDI读取任务卡死，已自动释放运行锁',
        '时间: ' + moment().format('YYYY-MM-DD HH:mm:ss') +
        '\n已运行: ' + Math.round(runningMs / 60000) + ' 分钟' +
        '\n已强制释放运行锁，请检查邮箱连接状态与 edi_mail_cursor 是否推进'
      )
      ediRunning = false
      ediRunningSince = 0
    } else {
      logger.warn('EDI读取上一轮尚未结束(' + Math.round(runningMs / 1000) + 's)，跳过本轮')
      // 长时间没有任何一轮跑完 = 已停摆，不能只靠人看日志
      if (!ediStaleAlerted && ediLastDoneAt && now - ediLastDoneAt > EDI_STALE_LIMIT) {
        ediStaleAlerted = true
        const idleMin = Math.round((now - ediLastDoneAt) / 60000)
        logger.error('EDI读取已 ' + idleMin + ' 分钟没有完成任何一轮，疑似停摆')
        await sendEdiAlert(
          'EDI读取长时间无进展',
          '时间: ' + moment().format('YYYY-MM-DD HH:mm:ss') +
          '\n已 ' + idleMin + ' 分钟没有完成任何一轮' +
          '\n请检查 edi_mail_cursor 游标与 EDI 邮箱连接'
        )
      }
      return
    }
  }
  ediRunning = true
  ediRunningSince = Date.now()
  // 强制释放锁时旧轮可能还在内存里挂着，它稍后收尾时不能把新一轮的锁也清掉
  const myRunId = ++ediRunSeq
  const ownsLock = () => ediRunSeq === myRunId
  try {
    logger.error('颤抖吧，要开始读取EDI文件了')
    let ediDepots = await tb_edi_depot.findAll({
      where: {
        state : GLBConfig.ENABLE,
      }
    })
    if(ediDepots && ediDepots.length > 0) {
      const stats = await ediMail.readEdiMail(ediDepots)
      if (stats && stats.error) {
        // 连不上邮箱 / 超时中断属于"本轮失败"，不能算成"没有新邮件"，否则会误报
        logger.error('EDI本轮读取失败: ' + stats.error + ' cost=' + stats.cost + 'ms')
      } else if (stats && stats.aborted) {
        logger.warn('EDI本轮因超时提前结束，已读 ' + stats.mails + ' 封，剩余留待下一轮')
      } else if (stats && stats.total === 0) {
        ediZeroReadCount++
        if (ediZeroReadCount >= 2) {
          logger.warn('EDI连续 ' + ediZeroReadCount + ' 轮没有读到邮件，请检查邮箱与发件方')
          if (ediZeroReadCount === 2) {
            await sendEdiAlert('EDI邮件连续两轮未读取到新邮件', '时间: ' + moment().format('YYYY-MM-DD HH:mm:ss') + '\n连续轮次: ' + ediZeroReadCount)
          }
        }
      } else {
        ediZeroReadCount = 0
      }
    }
    logger.error('停止颤抖吧，要结束读取EDI文件了')
  } catch (error) {
    logger.error(error)
  } finally {
    // 只有锁的持有者才能释放；被强制作废的旧轮收尾时不能动新一轮的锁
    if (ownsLock()) {
      ediRunning = false
      ediRunningSince = 0
      ediLastDoneAt = Date.now()
      ediStaleAlerted = false
    } else {
      logger.warn('上一轮EDI读取已超时作废，本次收尾不再释放运行锁')
    }
  }
  // 本轮读取结束、锁已释放后再接力回填；不 await，回填慢也不会拖住下一轮读取
  if (ownsLock()) {
    runEdiPending().catch(function () {})
  }
}

// 每日汇总：把昨天的读取/失败/待匹配情况发出来，避免再靠人盯日志
const ediDailyReportSchedule = async () => {
  try {
    const yesterday = moment().subtract(1, 'day').format('YYYY-MM-DD')
    const statusRows = await model.simpleSelect(
      `select task_status, count(*) as cnt from tbl_zhongtan_edi_mail_task
        where created_at >= ? and created_at < ? group by task_status`,
      [yesterday + ' 00:00:00', moment().format('YYYY-MM-DD') + ' 00:00:00']
    )
    const pendingRows = await model.simpleSelect(
      `select status, count(*) as cnt from tbl_zhongtan_edi_pending
        where created_at >= ? and created_at < ? group by status`,
      [yesterday + ' 00:00:00', moment().format('YYYY-MM-DD') + ' 00:00:00']
    )
    const statusMap = { '0': '处理中', '1': '成功', '2': '失败', '3': '未匹配堆场', '4': '部分待匹配', '5': '忽略(非EDI)' }
    const lines = ['EDI邮件读取日报 ' + yesterday]
    lines.push('--- 附件处理 ---')
    if (!statusRows || !statusRows.length) {
      lines.push('无记录')
    } else {
      for (let i = 0; i < statusRows.length; i++) {
        const row = statusRows[i]
        lines.push((statusMap[row.task_status] || row.task_status) + ': ' + row.cnt)
      }
    }
    lines.push('--- 待匹配池新增 ---')
    if (!pendingRows || !pendingRows.length) {
      lines.push('无记录')
    } else {
      for (let i = 0; i < pendingRows.length; i++) {
        const row = pendingRows[i]
        lines.push((row.status === '0' ? '待回填' : (row.status === '1' ? '已回填' : '已放弃')) + ': ' + row.cnt)
      }
    }
    logger.info(lines.join(' | '))
    await sendEdiAlert('EDI邮件读取日报 ' + yesterday, lines.join('\n'))
  } catch (error) {
    logger.error(error)
  } finally {
    // continue regardless of error
  }
}

const readBookingMailSchedule = async () => {
  try{
    logger.error('颤抖吧，要开始读取Booking文件了')
    await bookingMail.readBookingMail()
    logger.error('停止颤抖吧，要结束读取Booking文件了')
  } catch (error) {
    logger.error(error)
  } finally {
    // continue regardless of error
  }
}

module.exports = {
  resetDemurrageReceiptSeq: resetDemurrageReceiptSeq,
  calculationCurrentOverdueDays: calculationCurrentOverdueDays,
  expireFixedDepositCheck: expireFixedDepositCheck,
  importEmptyStockContainer: importEmptyStockContainer,
  resetPaymentAdviceNo: resetPaymentAdviceNo,
  calculationExportShipmentFee: calculationExportShipmentFee,
  readEdiMailSchedule: readEdiMailSchedule,
  readEdiPendingSchedule: readEdiPendingSchedule,
  ediDailyReportSchedule: ediDailyReportSchedule,
  readBookingMailSchedule: readBookingMailSchedule
}