const redisClient = require('server-utils').redisClient

const _ = require('lodash')
const common = require('../../../util/CommonUtil')
const moment = require('moment')
const GLBConfig = require('../../../util/GLBConfig')
const logger = require('../../../app/logger').createLogger(__filename)
const model = require('../../../app/model')
const opSrv = require('../../common/system/OperationPasswordServer')

const Op = model.Op

const tb_usergroup = model.common_usergroup
const tb_user = model.common_user
const tb_user_groups = model.common_user_groups
const tb_vessel = model.zhongtan_invoice_vessel
const tb_uploadfile = model.zhongtan_uploadfile
const tb_blacklist_log = model.zhongtan_customer_blacklist_log

exports.initAct = async () => {
  let returnData = {
    USER_CUSTOMER_TYPE: GLBConfig.USER_CUSTOMER_TYPE
  }
  let queryStr = `SELECT fee_data_code, fee_data_name FROM tbl_zhongtan_export_fee_data WHERE state = 1 GROUP BY fee_data_code ORDER BY fee_data_code`
  let replacements = []
  returnData.EXPORT_SHIPMENTS= await model.simpleSelect(queryStr, replacements)
  return common.success(returnData)
}

exports.searchAct = async req => {
  let doc = common.docValidate(req),
    returnData = {}

  let queryStr = 'select * from tbl_common_user where state = "1" and user_type = "' + GLBConfig.TYPE_CUSTOMER + '"'
  let replacements = []

  if (doc.search_text) {
    queryStr += ' and (user_username like ? or user_email like ? or user_phone like ? or user_name like ? or user_address like ?)'
    let search_text = '%' + doc.search_text + '%'
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
  }
  if (doc.search_tin) {
    queryStr += ' and user_tin like ? '
    replacements.push('%' + doc.search_tin + '%')
  }
  if (doc.search_finance) {
    queryStr += ' and (u8_code like ? or u8_alias like ? or u8_vendor_code like ? or u8_vendor_alias like ?) '
    let search_finance = '%' + doc.search_finance + '%'
    replacements.push(search_finance)
    replacements.push(search_finance)
    replacements.push(search_finance)
    replacements.push(search_finance)
  }
  queryStr += ' order by user_blacklist desc, user_username'
  let result = await model.queryWithCount(doc, queryStr, replacements)

  returnData.total = result.count
  returnData.rows = []

  for (let ap of result.data) {
    delete ap.user_password
    returnData.rows.push(ap)
  }

  return common.success(returnData)
}

exports.addAct = async req => {
  let doc = common.docValidate(req)

  let usergroup = await tb_usergroup.findOne({
    where: {
      usergroup_code: 'CUSTOMER'
    }
  })

  if (usergroup) {
    let adduser = null
    if(doc.user_tin) {
      adduser = await tb_user.findOne({
        where: {
          state: GLBConfig.ENABLE,
          [Op.or]: [{ user_phone: doc.user_phone }, { user_username: doc.user_username.trim() }, { user_name: doc.user_name.trim() }, { user_tin: doc.user_tin.trim() }]
        }
      })
      if (adduser) {
        return common.error('operator_02')
      }
    } else {
      adduser = await tb_user.findOne({
        where: {
          state: GLBConfig.ENABLE,
          [Op.or]: [{ user_phone: doc.user_phone }, { user_username: doc.user_username.trim() }, { user_name: doc.user_name.trim() }]
        }
      })
      if (adduser) {
        return common.error('operator_02')
      }
    }
    if(doc.payment_atta_files && doc.payment_atta_files.length > 0) {
      for(let f of doc.payment_atta_files) {
        let fileInfo = await common.fileSaveMongo(f.response.info.path, 'zhongtan')
        await tb_uploadfile.create({
          api_name: 'PAYMENT ADVICE ATTACHMENT',
          user_id: user.user_id,
          uploadfile_index1: obj.payment_advice_id,
          uploadfile_name: fileInfo.name,
          uploadfile_url: fileInfo.url,
          uploadfile_state: 'AP',
          uploadfile_amount: doc.payment_advice_amount,
          uploadfile_currency: doc.payment_advice_currency
        })
      }
    }
    let customer_files = []
    if(doc.customer_atta_files && doc.customer_atta_files.length > 0) {
      for(let f of doc.customer_atta_files) {
        let fileInfo = await common.fileSaveMongo(f.response.info.path, 'zhongtan')
        customer_files.push(fileInfo.url)
      }
    }
    
    adduser = await tb_user.create({
      user_type: GLBConfig.TYPE_CUSTOMER,
      user_username: doc.user_username.trim(),
      user_email: doc.user_email.trim(),
      user_phone: doc.user_phone ? doc.user_phone.trim() : '',
      user_password: GLBConfig.INITPASSWORD,
      user_name: doc.user_name.trim(),
      user_gender: doc.user_gender,
      user_address: doc.user_address.trim(),
      user_address1: doc.user_address1,
      user_address2: doc.user_address2,
      user_zipcode: doc.user_zipcode,
      user_customer_type: doc.user_customer_type,
      user_tin: doc.user_tin ? doc.user_tin.trim() : '',
      user_vrn: doc.user_vrn ? doc.user_vrn.trim() : '',
      user_bank_account_usd: doc.user_bank_account_usd ? doc.user_bank_account_usd.trim() : '',
      user_bank_account_tzs: doc.user_bank_account_tzs ? doc.user_bank_account_tzs.trim() : '',
      export_split_shipment: doc.export_split_shipment ? doc.export_split_shipment : [],
      user_rate: doc.user_rate,
      u8_code: doc.u8_code,
      u8_alias: doc.u8_alias,
      u8_vendor_code: doc.u8_vendor_code,
      u8_vendor_alias: doc.u8_vendor_alias,
      user_attachment: customer_files
    })

    await tb_user_groups.create({
      user_id: adduser.user_id,
      usergroup_id: usergroup.usergroup_id
    })

    let returnData = JSON.parse(JSON.stringify(adduser))
    delete returnData.user_password

    return common.success(returnData)
  } else {
    return common.error('customer_01')
  }
}

exports.modifyAct = async req => {
  let doc = common.docValidate(req)
  let user_name = doc.new.user_name.trim()
  let user_phone = doc.new.user_phone ? doc.new.user_phone.trim() : ''
  let user_tin = doc.new.user_tin ? doc.new.user_tin.trim() : ''
  if(user_name) {
    let existUser = await tb_user.findOne({
      where: {
        user_name: user_name,
        state: GLBConfig.ENABLE,
        user_id: {
          [Op.ne]: doc.old.user_id
        }
      }
    })
    if(existUser) {
      return common.error('customer_02')
    }
  }
  if(user_phone) {
    let existUser = await tb_user.findOne({
      where: {
        user_phone: user_phone,
        state: GLBConfig.ENABLE,
        user_id: {
          [Op.ne]: doc.old.user_id
        }
      }
    })
    if(existUser) {
      return common.error('customer_03')
    }
  }
  if(user_tin) {
    let existUser = await tb_user.findOne({
      where: {
        user_tin: user_tin,
        state: GLBConfig.ENABLE,
        user_id: {
          [Op.ne]: doc.old.user_id
        }
      }
    })
    if(existUser) {
      return common.error('customer_04')
    }
  }
  let modiuser = await tb_user.findOne({
    where: {
      user_id: doc.old.user_id,
      state: GLBConfig.ENABLE
    }
  })
  if (modiuser) {
    modiuser.user_email = doc.new.user_email
    modiuser.user_phone = doc.new.user_phone ? doc.new.user_phone.trim() : ''
    modiuser.user_name = doc.new.user_name.trim()
    modiuser.user_gender = doc.new.user_gender
    modiuser.user_avatar = doc.new.user_avatar
    modiuser.user_address = doc.new.user_address.trim()
    modiuser.user_address1 = doc.new.user_address1
    modiuser.user_address2 = doc.new.user_address2
    modiuser.user_state = doc.new.user_state
    modiuser.user_zipcode = doc.new.user_zipcode
    modiuser.user_customer_type = doc.new.user_customer_type
    modiuser.user_tin = doc.new.user_tin ? doc.new.user_tin.trim() : ''
    modiuser.user_vrn = doc.new.user_vrn ? doc.new.user_vrn.trim() : ''
    modiuser.user_bank_account_usd = doc.new.user_bank_account_usd ? doc.new.user_bank_account_usd.trim() : ''
    modiuser.user_bank_account_tzs = doc.new.user_bank_account_tzs ? doc.new.user_bank_account_tzs.trim() : ''
    modiuser.export_split_shipment = doc.new.export_split_shipment ? doc.new.export_split_shipment : []
    modiuser.user_rate = doc.new.user_rate
    modiuser.u8_code = doc.new.u8_code
    modiuser.u8_alias = doc.new.u8_alias
    modiuser.u8_vendor_code = doc.new.u8_vendor_code
    modiuser.u8_vendor_alias = doc.new.u8_vendor_alias
    let user_attachment = []
    if(doc.new.customer_atta_files && doc.new.customer_atta_files.length > 0) {
      if(modiuser.user_attachment && modiuser.user_attachment.length > 0) {
        user_attachment = modiuser.user_attachment
      }
      for(let f of doc.new.customer_atta_files) {
        let fileInfo = await common.fileSaveMongo(f.response.info.path, 'zhongtan')
        user_attachment.push(fileInfo.url)
      }
    }
    modiuser.user_attachment = user_attachment
    await modiuser.save()

    let returnData = JSON.parse(JSON.stringify(modiuser))
    delete returnData.user_password
    logger.debug('modify success')
    return common.success(returnData)
  } else {
    return common.error('operator_03')
  }
}

exports.deleteAct = async req => {
  let doc = common.docValidate(req)

  let deluser = await tb_user.findOne({
    where: {
      user_id: doc.user_id,
      state: GLBConfig.ENABLE
    }
  })

  if (deluser) {
    deluser.state = GLBConfig.DISABLE
    await deluser.save()
    redisClient.del(['REDISKEYAUTH', 'WEB', deluser.user_id].join('_'))
    redisClient.del(['REDISKEYAUTH', 'MOBILE', deluser.user_id].join('_'))
    return common.success()
  } else {
    return common.error('operator_03')
  }
}

exports.changeBlacklistAct = async req => {
  let doc = common.docValidate(req)
  let modiuser = await tb_user.findOne({
    where: {
      user_id: doc.user_id,
      state: GLBConfig.ENABLE
    }
  })
  if (modiuser) {
    let beforeStatus = modiuser.user_blacklist
    modiuser.user_blacklist = doc.user_blacklist
    if(doc.user_blacklist === GLBConfig.ENABLE) {
      modiuser.blacklist_from = GLBConfig.ENABLE
    } else {
      modiuser.blacklist_from = GLBConfig.DISABLE
    }
    await modiuser.save()

    let operator = req.user || {}
    await writeBlacklistLog({
      customer_id: doc.user_id,
      customer_name: modiuser.user_name,
      action: doc.user_blacklist === GLBConfig.ENABLE ? 'LOCK' : 'UNLOCK',
      source: 'MANUAL',
      reason_code: 'MANUAL',
      reason_text: doc.blacklist_remark || (doc.user_blacklist === GLBConfig.ENABLE ? '人工锁定' : '人工解除'),
      order_no: modiuser.blacklist_order || null,
      before_status: beforeStatus,
      after_status: doc.user_blacklist,
      operator_id: operator.user_id || null,
      operator_name: operator.user_name || operator.user_username || null
    })

    // 人工解锁：同步复核共用同一票箱的关联客户（如箱挂代理、票开收货人）
    let related = []
    if (doc.user_blacklist === GLBConfig.DISABLE) {
      related = await syncReleaseRelated(doc.user_id, modiuser.user_name, operator)
    }
    return common.success({ related: related })
  } else {
    return common.error('operator_03')
  }
}

exports.exportCustomerAct = async(req, res) => {
  let doc = common.docValidate(req)
  let queryStr = 'select * from tbl_common_user where state = "1" and user_type = "' + GLBConfig.TYPE_CUSTOMER + '"'
  let replacements = []

  if (doc.search_text) {
    queryStr += ' and (user_username like ? or user_email like ? or user_phone like ? or user_name like ? or user_address like ?)'
    let search_text = '%' + doc.search_text + '%'
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
    replacements.push(search_text)
  }
  queryStr += ' order by user_blacklist desc, user_username'
  let result = await model.simpleSelect(queryStr, replacements)
  let renderData = []

  for (let r of result) {
    if(r.user_customer_type) {
      for(let t of GLBConfig.USER_CUSTOMER_TYPE) {
        if(r.user_customer_type === t.id) {
          r.user_customer_type_name = t.text
        }
      }
    }
    renderData.push(r)
  }

  let filepath = await common.ejs2xlsx('CustomerTemplate.xlsx', renderData)

  res.sendFile(filepath)
}

exports.changeRateAct = async req => {
  let doc = common.docValidate(req)
  let modiuser = await tb_user.findOne({
    where: {
      user_id: doc.user_id,
      state: GLBConfig.ENABLE
    }
  })
  if (modiuser) {
    modiuser.user_rate = doc.user_rate
    await modiuser.save()
    return common.success()
  } else {
    return common.error('operator_03')
  }
}

exports.checkPasswordAct = async req => {
  let doc = common.docValidate(req)
  let check = await opSrv.checkPassword(doc.action, doc.checkPassword)
  if(check) {
    return common.success()
  } else {
    return common.error('auth_24')
  }
}

exports.checkBlacklistAct = async user_id => {
  if(user_id) {
    let user = await tb_user.findOne({
      where: {
        user_id: user_id,
        state: GLBConfig.ENABLE
      }
    })
    if(user && user.user_blacklist && user.user_blacklist === '0') {
      return false
    }
  } 
  return true
}

/**
 * 金额字段在库里是 varchar(50)，可能存在千分位、空格、空串。
 * 原实现用 parseInt，遇到 "19,850.00" 会解析成 19，"19850.00" 会截断小数，导致金额判断失真。
 */
const parseAmount = v => {
  if (v === null || v === undefined) return 0
  if (typeof v === 'number') return isNaN(v) ? 0 : v
  let s = String(v).replace(/,/g, '').replace(/\s/g, '')
  if (!s) return 0
  let n = parseFloat(s)
  return isNaN(n) ? 0 : n
}

// 日期字段同样是 varchar，历史上存在 DD/MM/YYYY、YYYY-MM-DD 混用，
// 还混着上游 format 出来的字面量 "Invalid date"，统一交给 DateUtil 处理
const parseDateValue = require('../../../util/DateUtil').parseDateValue

const DISCHARGE_CHECK_START = moment('2020-12-31', 'YYYY-MM-DD')

// 该箱应缴纳的超期费。
// 业务口径（2026-12 确认）：实际金额 = 按 EDI 还箱日（含计算页手工录入的还箱日）计算出来的金额，
// 因此已还箱一律以实际口径为准；不能和开票口径取大，否则开票金额虚高（开票早于还箱、或改过还箱日）
// 的箱，客户按实际金额付清仍会被判欠费。
// 实际口径还没算出来（免箱天/费率缺失、EDI 未回写）时退回开票口径兜底；
// 未还箱没有实际口径，也用开票口径（即已开票的应收金额）。
const containerDueAmount = (r, isReturned) => {
  let invoiceAmount = parseAmount(r.invoice_containers_empty_return_overdue_amount)
  if (!isReturned) return invoiceAmount
  let actualRaw = r.invoice_containers_actually_return_overdue_amount
  let hasActual = actualRaw !== null && actualRaw !== undefined && String(actualRaw).trim() !== ''
  return hasActual ? parseAmount(actualRaw) : invoiceAmount
}

// 该箱已抵扣金额（收据 + 减免）
const containerPaidAmount = r => {
  return parseAmount(r.invoice_containers_empty_return_overdue_amount_receipt) +
    parseAmount(r.invoice_containers_empty_return_overdue_deduction)
}

/**
 * 是否纳入超期费判定：
 * 1. 卸船时间必须晚于 2020/7/1（之前的未入系统，存在未核销情况，沿用原有 2020-12-31 口径）
 * 2. SOC 箱、拍卖箱不判断
 */
const isDemurrageCheckTarget = async (r, vesselCache) => {
  if (r.invoice_containers_type === 'S' || r.invoice_containers_auction === '1') {
    return false
  }
  let discharge = parseDateValue(r.invoice_containers_edi_discharge_date)
  if (!discharge && r.invoice_vessel_id) {
    let vessel = null
    if (vesselCache && vesselCache.has(r.invoice_vessel_id)) {
      vessel = vesselCache.get(r.invoice_vessel_id)
    } else {
      vessel = await tb_vessel.findOne({ where: { invoice_vessel_id: r.invoice_vessel_id } })
      if (vesselCache) vesselCache.set(r.invoice_vessel_id, vessel)
    }
    if (vessel) discharge = parseDateValue(vessel.invoice_vessel_ata)
  }
  if (!discharge) return false
  return discharge.isAfter(DISCHARGE_CHECK_START, 'day')
}

/**
 * 单箱判定：返回 { due, paid, unpaid, lockReason, outstanding }
 * 还箱判定：只要箱上有还箱日（EDI 邮件写入或计算页人工录入）即视为“已还箱”，走规则①；
 * 人工录入的还箱日同样作数，只有完全没有还箱日的箱才算“未还箱”，走规则②。
 * 注：source 字段仅作来源留痕，不再参与判定。
 * lockReason 非空 → 该箱足以锁定客户；outstanding → 该箱仍欠费，阻止“已结清”解除。
 */
const evaluateOneContainer = async (r, vesselCache) => {
  if (!(await isDemurrageCheckTarget(r, vesselCache))) return null

  let returnDate = parseDateValue(r.invoice_containers_actually_return_date)
  let due = containerDueAmount(r, !!returnDate)
  let paid = containerPaidAmount(r)
  let unpaidOne = due - paid
  let hasReceipt = !!(r.invoice_containers_empty_return_date_receipt_no
    || r.invoice_containers_empty_return_date_receipt
    || parseAmount(r.invoice_containers_empty_return_overdue_amount_receipt) > 0)
  let receiptDate = parseDateValue(r.invoice_containers_empty_return_date_receipt)
  let declaredDays = parseAmount(r.invoice_containers_empty_return_overdue_days)
  // current_overdue_days 是每日任务按“免箱期至还箱日/今天”重算的天数；
  // 申报天数（empty_return_overdue_days）是开票时按还箱日算的静态值，只在没算过 current 时兜底。
  let currentVal = r.invoice_containers_current_overdue_days
  let hasCurrent = currentVal !== null && currentVal !== undefined && String(currentVal).trim() !== ''
  let currentDays = hasCurrent ? parseAmount(currentVal) : null

  let res = {
    due: due,
    paid: paid,
    unpaid: unpaidOne > 0.01 ? Math.round(unpaidOne * 100) / 100 : 0,
    lockReason: null,
    outstanding: false
  }

  if (returnDate) {
    // 规则①：已还箱（EDI 或人工录入），超过 3 天宽限期，滞期费未结清 → 拉黑
    let graceOver = moment().startOf('day').diff(returnDate.clone().startOf('day'), 'days') > 3
    if (!graceOver) {
      // 宽限期内不构成锁定原因，但欠费仍阻止自动解除（避免刚还箱就先解开）
      res.outstanding = res.unpaid > 0
      return res
    }
    if (due > 0) {
      if (res.unpaid > 0) {
        // 不再用“金额>0”以外的条件做豁免：没有收据就是未结清
        res.lockReason = !hasReceipt ? 'INVOICE_3'
          : (parseAmount(r.invoice_containers_empty_return_overdue_deduction) > 0 ? 'INVOICE_1' : 'INVOICE_2')
        res.outstanding = true
      }
    } else {
      // 应缴为 0：只有“免箱期内还箱”才真的不用缴费；超期天数>0 说明费用没算出来或被改写成 0
      let overdueDays = Math.max(declaredDays, currentDays === null ? 0 : currentDays)
      if (overdueDays > 0) {
        res.lockReason = 'INVOICE_6'
        res.outstanding = true
      }
    }
    return res
  }

  // 规则②：完全没有还箱日（EDI 未收到、也没人工录入过）→ 免箱期后超期 30 天锁定；
  // 滞期费付到哪天就解锁到哪天，超过后继续锁定。
  if (receiptDate && !moment().isAfter(receiptDate, 'day')) {
    // 已付到覆盖日，欠费尚未形成
    return res
  }
  let overdueDays = currentDays === null ? declaredDays : currentDays
  if (overdueDays > 30) {
    res.lockReason = receiptDate ? 'INVOICE_4' : 'INVOICE_5'
    res.outstanding = true
  } else {
    res.outstanding = res.unpaid > 0
  }
  return res
}

/**
 * 提单级合计豁免（业务口径，2026-12 用户确认）：
 * 同一提单号下，已开收据 + 减免金额合计 “大于或等于” 计算出来的超期费合计时，
 * 视为该提单已结清——多收部分可覆盖同票少收箱，不拉黑，也不阻止自动解除。
 * 减免视同收讫（公司已批准免收）；只有“已收合计不足”时才按单箱判定。
 * 无应缴且无收款的提单不参与豁免，避免“超期费被改成 0”的箱（INVOICE_6）被当成结清。
 * 只汇总纳入判定范围的箱（SOC/拍卖/2020 年前卸船已排除）。
 * 历史说明：早期曾因 NTWARI(COSU6424029090) “多收 750 抵少收 330” 而禁用提单抵扣，
 * 现按最新业务口径恢复：合计收足（含打平）即视为该提单结清。
 */

// 规则分布名称：代码 → 规则序号 + 中文名称（导出清单、审计日志、任务日志统一用它核对
const BLACKLIST_RULE_NAME = {
  INVOICE_1: '规则①-已还箱超3天未结清(有减免)',
  INVOICE_2: '规则①-已还箱超3天未结清(收款不足)',
  INVOICE_3: '规则①-已还箱超3天未结清(无收据)',
  INVOICE_4: '规则②-未还箱免箱后超30天(已开票未付)',
  INVOICE_5: '规则②-未还箱免箱后超30天(无收据)',
  INVOICE_6: '规则①-已还箱超3天未结清(超期费未计算或被改成0)',
  MNR_1: '修箱费-已开票未收据',
  UNUSUAL_1: '异常票-已开票未收据',
  SETTLED: '自动解除-超期费已结清或已付到覆盖日',
  MANUAL: '人工操作'
}

exports.getBlacklistRuleName = code => BLACKLIST_RULE_NAME[code] || null

// 黑名单原因代码 → 可读描述
const BLACKLIST_REASON_TEXT = {
  INVOICE_1: '已还箱超过3天宽限期，收据与减免合计少于应缴超期费',
  INVOICE_2: '已还箱超过3天宽限期，已收金额少于应缴超期费',
  INVOICE_3: '已还箱超过3天宽限期，尚未收到超期费收据',
  INVOICE_4: '未还箱，收据支付截止日期已过且超期超过30天，费用未付',
  INVOICE_5: '未还箱，超期超过30天且费用未付',
  INVOICE_6: '已还箱超过3天宽限期，超期天数大于0但超期费为0（未计算或被人工改成0）',
  MNR_1: '修箱费已开票但未收到收据',
  UNUSUAL_1: '异常票已开票但未收到收据'
}

/**
 * 写黑名单操作记录。日志失败不能影响业务，因此整体 try/catch。
 */
const writeBlacklistLog = async doc => {
  try {
    let amountStr = v => (v === null || v === undefined || v === '' ? null : String(v))
    await tb_blacklist_log.create({
      blacklist_customer_id: doc.customer_id,
      blacklist_customer_name: doc.customer_name || null,
      blacklist_action: doc.action,
      blacklist_source: doc.source,
      blacklist_reason_code: doc.reason_code || null,
      blacklist_rule_name: BLACKLIST_RULE_NAME[doc.reason_code] || null,
      blacklist_reason_text: doc.reason_text || null,
      blacklist_order_no: doc.order_no || null,
      blacklist_bl_no: doc.bl_no || null,
      blacklist_container_no: doc.container_no || null,
      blacklist_container_id: doc.container_id || null,
      blacklist_due_amount: amountStr(doc.due),
      blacklist_paid_amount: amountStr(doc.paid),
      blacklist_unpaid_amount: amountStr(doc.unpaid),
      blacklist_before_status: doc.before_status || null,
      blacklist_after_status: doc.after_status || null,
      blacklist_operator_id: doc.operator_id || null,
      blacklist_operator_name: doc.operator_name || '系统自动'
    })
    return true
  } catch (error) {
    logger.error('[blacklist-log] write failed: ' + error.stack)
    return false
  }
}

/**
 * 找出与某客户共用过同一票箱的其他客户。
 * 场景：箱记在 A（代理/中间商）名下、超期费票据开给 B（收货人），
 * 人工解除 B 时 A 仍被锁在同一票箱上，需要一并复核。
 * 箱来源：①当前挂在该客户名下的箱；②该客户黑名单留痕里出现过的箱（箱可能已改挂他人）。
 */
const findRelatedCustomers = async user_id => {
  let idSet = new Set()
  let rows = await model.simpleSelect(
    `SELECT invoice_containers_id FROM tbl_zhongtan_invoice_containers
      WHERE state = 1 AND invoice_containers_customer_id = ?`, [user_id])
  for (let r of (rows || [])) idSet.add(r.invoice_containers_id)

  let logs = await model.simpleSelect(
    `SELECT blacklist_container_id FROM tbl_zhongtan_customer_blacklist_log
      WHERE blacklist_customer_id = ? AND blacklist_container_id IS NOT NULL
      ORDER BY created_at DESC LIMIT 50`, [user_id])
  for (let r of (logs || [])) idSet.add(r.blacklist_container_id)

  if (idSet.size === 0) return []
  let idList = Array.from(idSet)
  let holders = idList.map(() => '?').join(',')
  let owners = await model.simpleSelect(
    `SELECT DISTINCT invoice_containers_customer_id AS cid FROM tbl_zhongtan_invoice_containers
      WHERE invoice_containers_id IN (${holders})
        AND invoice_containers_customer_id IS NOT NULL
        AND invoice_containers_customer_id <> ''
        AND invoice_containers_customer_id <> ?`, idList.concat([user_id]))
  return (owners || []).map(o => o.cid).filter(Boolean)
}

/**
 * 人工解除黑名单时，同步复核关联客户：
 * 各自按自己的判定结果处理——判定为“不需拉黑且已结清”的自动解除，有欠费的原样保留。
 * 人工锁定的客户不动。
 */
const syncReleaseRelated = async (user_id, customer_name, operator) => {
  let related = []
  let cids = []
  let sourceName = customer_name
  if (!sourceName) {
    try {
      let cu = await tb_user.findOne({ where: { user_id: user_id, state: GLBConfig.ENABLE } })
      sourceName = cu ? cu.user_name : user_id
    } catch (e) {
      sourceName = user_id
    }
  }
  try {
    cids = await findRelatedCustomers(user_id)
  } catch (error) {
    logger.error('[blacklist] find related customers failed: ' + error.stack)
    return related
  }

  for (let cid of cids) {
    try {
      let u = await tb_user.findOne({
        where: { user_id: cid, state: GLBConfig.ENABLE }
      })
      if (!u) continue
      // 只处理已被自动锁定的关联客户
      if (u.user_blacklist !== GLBConfig.ENABLE) continue
      if (u.blacklist_from !== GLBConfig.DISABLE) {
        related.push({ user_id: cid, user_name: u.user_name, action: 'manual_skip' })
        continue
      }
      let ret = await exports.applyCustomerBlacklist(cid, {
        apply: true,
        operator: operator,
        ctx: { doc_no: '关联客户同步复核（由 ' + sourceName + ' 解除黑名单触发）' }
      })
      related.push({
        user_id: cid,
        user_name: u.user_name,
        action: ret.action,
        reason_code: ret.reasonCode || null,
        settled: ret.settled,
        unpaid: ret.unpaid
      })
    } catch (error) {
      logger.error('[blacklist] sync release related failed ' + cid + ': ' + error.stack)
      related.push({ user_id: cid, action: 'error' })
    }
  }
  return related
}

/**
 * 客户黑名单判定（只读，不写库）
 * settled 表示该客户超期费是否已全部结清，用于“解除黑名单必须已结清”的保护。
 */
exports.evaluateCustomerBlacklist = async user_id => {
  if (!user_id) return null

  let user = await tb_user.findOne({
    where: {
      user_id: user_id,
      state: GLBConfig.ENABLE
    }
  })
  if (!user) return null

  // 只要可能有超期费就纳入：申报超期天数 / 当前超期天数 / 应缴金额 任一大于 0
  let queryStr = `SELECT * FROM tbl_zhongtan_invoice_containers
    WHERE state = 1 AND invoice_containers_customer_id = ?
      AND ((invoice_containers_actually_return_overdue_amount + 0) > 0
        OR (invoice_containers_empty_return_overdue_amount + 0) > 0
        OR (invoice_containers_current_overdue_days + 0) > 0
        OR (invoice_containers_empty_return_overdue_days + 0) > 0)`
  let result = await model.simpleSelect(queryStr, [user_id])
  result = result || []

  let queryMnrStr = `SELECT * FROM tbl_zhongtan_container_mnr_ledger WHERE state = 1 AND mnr_ledger_invoice_no IS NOT NULL AND mnr_ledger_receipt_no IS NULL AND mnr_ledger_corresponding_payer_id = ? `
  let mnrResult = await model.simpleSelect(queryMnrStr, [user_id])
  mnrResult = mnrResult || []

  let queryUnusualStr = `SELECT * FROM tbl_zhongtan_unusual_invoice WHERE state = 1 AND unusual_invoice_no IS NOT NULL AND unusual_receipt_no IS NULL AND unusual_invoice_party = ? `
  let unusualResult = await model.simpleSelect(queryUnusualStr, [user_id])
  unusualResult = unusualResult || []

  let shouldBlacklist = false
  let order = null
  let reasonCode = null
  let hit = null
  let details = []
  let unpaidDetails = []
  let totalUnpaid = 0
  let outstandingCount = 0
  let vesselCache = new Map()

  // 第一步：逐箱判定
  let evaluated = []
  for (let r of result) {
    let one = await evaluateOneContainer(r, vesselCache)
    if (!one) continue
    evaluated.push({ r: r, one: one })
  }

  // 第二步：提单级合计豁免（口径见上方说明）
  let blGroups = new Map()
  for (let item of evaluated) {
    let bl = String(item.r.invoice_containers_bl || '').trim()
    // 没有提单号的箱自成一组，避免把不相干的箱凑到一起
    let key = bl ? 'BL:' + bl : 'C:' + item.r.invoice_containers_id
    if (!blGroups.has(key)) blGroups.set(key, { bl: bl || null, items: [] })
    blGroups.get(key).items.push(item)
  }
  let waived = []
  let waivedTotalUnpaid = 0
  for (let g of blGroups.values()) {
    let sumDue = 0
    let sumPaid = 0
    for (let it of g.items) {
      sumDue += it.one.due
      // 已收 = 收据 + 减免（减免视同收讫）
      sumPaid += it.one.paid
    }
    sumDue = Math.round(sumDue * 100) / 100
    sumPaid = Math.round(sumPaid * 100) / 100
    // 无应缴也无收款：不豁免，保留“超期费未计算/被改成0”的锁定
    if (sumDue <= 0 && sumPaid <= 0) continue
    // 已收合计大于或等于应缴合计即视为结清（打平也算）
    if (sumPaid < sumDue - 0.01) continue

    let affected = []
    for (let it of g.items) {
      if (!it.one.lockReason && !it.one.outstanding) continue
      affected.push({
        container_id: it.r.invoice_containers_id,
        container_no: it.r.invoice_containers_no,
        due: it.one.due,
        paid: it.one.paid,
        unpaid: it.one.unpaid,
        reason: it.one.lockReason || null
      })
      if (it.one.unpaid > 0) waivedTotalUnpaid += it.one.unpaid
      it.one.lockReason = null
      it.one.outstanding = false
      it.one.waivedByBl = true
    }
    if (affected.length > 0) {
      waived.push({ bl: g.bl, sum_due: sumDue, sum_paid: sumPaid, containers: affected })
    }
  }
  waivedTotalUnpaid = Math.round(waivedTotalUnpaid * 100) / 100

  // 第三步：汇总（提单豁免后的结果）
  for (let item of evaluated) {
    let r = item.r
    let one = item.one

    if (one.unpaid > 0) {
      // 被提单合计豁免的箱不再计入“未结清欠费”
      if (!one.waivedByBl) totalUnpaid += one.unpaid
      unpaidDetails.push({
        container_id: r.invoice_containers_id,
        container_no: r.invoice_containers_no,
        bl: r.invoice_containers_bl,
        due: one.due,
        paid: one.paid,
        unpaid: one.unpaid,
        waived_by_bl: !!one.waivedByBl
      })
    }
    if (one.outstanding) outstandingCount++

    if (one.lockReason) {
      details.push({
        container_id: r.invoice_containers_id,
        container_no: r.invoice_containers_no,
        bl: r.invoice_containers_bl,
        order_no: r.invoice_containers_empty_return_date_receipt_no,
        reason: one.lockReason + '_' + r.invoice_containers_id,
        due: one.due,
        paid: one.paid,
        unpaid: one.unpaid
      })
      if (!shouldBlacklist) {
        shouldBlacklist = true
        reasonCode = one.lockReason
        order = reasonCode + '_' + r.invoice_containers_id
        hit = details[details.length - 1]
      }
    }
  }

  if (!shouldBlacklist && mnrResult.length > 0) {
    shouldBlacklist = true
    order = 'MNR_1_' + mnrResult[0].container_mnr_ledger_id
    reasonCode = 'MNR_1'
    hit = {
      mnr_id: mnrResult[0].container_mnr_ledger_id,
      order_no: mnrResult[0].mnr_ledger_invoice_no,
      reason: order
    }
    details.push(hit)
  }

  if (!shouldBlacklist && unusualResult.length > 0) {
    shouldBlacklist = true
    order = 'UNUSUAL_1_' + unusualResult[0].unusual_invoice_id
    reasonCode = 'UNUSUAL_1'
    hit = {
      unusual_id: unusualResult[0].unusual_invoice_id,
      order_no: unusualResult[0].unusual_invoice_no,
      reason: order
    }
    details.push(hit)
  }

  // 是否已结清：以每箱的 outstanding 为准（与锁定判定同一套口径），
  // 不能只看“金额字段为 0”——应缴被人工改成 0 的箱也算未结清。
  totalUnpaid = Math.round(totalUnpaid * 100) / 100
  let settled = outstandingCount === 0 && mnrResult.length === 0 && unusualResult.length === 0

  return {
    user: user,
    shouldBlacklist: shouldBlacklist,
    order: order,
    reasonCode: reasonCode,
    hit: hit,
    settled: settled,
    totalUnpaid: totalUnpaid,
    unpaidDetails: unpaidDetails,
    details: details,
    outstandingCount: outstandingCount,
    // 提单级合计豁免明细：bl / 提单应缴合计 / 提单已收合计(收据+减免) / 被豁免的箱
    waived: waived,
    waivedTotalUnpaid: waivedTotalUnpaid
  }
}

/**
 * 按判定结果落库，返回动作：blacklist / release / keep / manual_skip / none
 * 关键保护：只有“判定不需要拉黑”且“超期费已结清”时才自动解除黑名单。
 * 原实现只看当次判定结果，导致客户在还箱当日（未满 3 天宽限期）就被解除黑名单，
 * 而后续再无触发点，欠款就一直挂着不拉黑。
 */
exports.applyCustomerBlacklist = async (user_id, options) => {
  let apply = !!(options && options.apply)
  let operator = (options && options.operator) || null
  // 触发上下文（收据号/提单/箱号），用于解锁审计留痕
  let ctx = (options && options.ctx) || {}
  let ev = await exports.evaluateCustomerBlacklist(user_id)
  if (!ev) return { action: 'none' }

  let user = ev.user
  let beforeStatus = user.user_blacklist
  let prevOrder = user.blacklist_order
  if (user.blacklist_from !== GLBConfig.DISABLE) {
    // 人工锁定的客户，自动逻辑不再干预
    return { action: 'manual_skip', shouldBlacklist: ev.shouldBlacklist, settled: ev.settled, reasonCode: ev.reasonCode }
  }

  let logBase = {
    customer_id: user_id,
    customer_name: user.user_name,
    source: 'AUTO',
    operator_id: operator ? operator.user_id : null,
    operator_name: operator ? (operator.user_name || operator.user_id) : '系统自动',
    before_status: beforeStatus
  }

  if (beforeStatus === GLBConfig.DISABLE) {
    if (ev.shouldBlacklist) {
      if (apply) {
        user.user_blacklist = GLBConfig.ENABLE
        user.blacklist_order = ev.order
        await user.save()
        let h = ev.hit || {}
        await writeBlacklistLog(Object.assign({}, logBase, {
          action: 'LOCK',
          reason_code: ev.reasonCode,
          reason_text: BLACKLIST_REASON_TEXT[ev.reasonCode] || null,
          order_no: h.order_no || null,
          bl_no: h.bl || null,
          container_no: h.container_no || null,
          container_id: h.container_id || null,
          due: h.due,
          paid: h.paid,
          unpaid: h.due === undefined ? ev.totalUnpaid : Math.max(0, (h.due || 0) - (h.paid || 0)),
          after_status: GLBConfig.ENABLE
        }))
      }
      return { action: 'blacklist', order: ev.order, settled: ev.settled, reasonCode: ev.reasonCode }
    }
    return { action: 'none', settled: ev.settled }
  }

  if (!ev.shouldBlacklist && ev.settled) {
    if (apply) {
      user.user_blacklist = GLBConfig.DISABLE
      user.blacklist_order = null
      await user.save()
      await writeBlacklistLog(Object.assign({}, logBase, {
        action: 'UNLOCK',
        reason_code: 'SETTLED',
        reason_text: '超期费及修箱费/异常票已全部结清，自动解除'
          + (ctx.receipt_no || ctx.doc_no
            ? '（' + [ctx.doc_no ? '单据 ' + ctx.doc_no : null, ctx.receipt_no ? '收据 ' + ctx.receipt_no : null].filter(Boolean).join(' / ') + '）'
            : ''),
        order_no: prevOrder || null,
        bl_no: ctx.bl_no || null,
        container_no: ctx.container_no || null,
        container_id: ctx.container_id || null,
        unpaid: 0,
        after_status: GLBConfig.DISABLE
      }))
    }
    return { action: 'release', settled: ev.settled, prev_order: prevOrder }
  }

  return {
    action: 'keep',
    shouldBlacklist: ev.shouldBlacklist,
    settled: ev.settled,
    unpaid: ev.totalUnpaid,
    reasonCode: ev.reasonCode,
    waived: ev.waived ? ev.waived.length : 0,
    waivedTotal: ev.waivedTotalUnpaid || 0
  }
}

/**
 * 检查客户是否有进口超期,并自动设置黑名单
 * @param {} user_id
 */
exports.importDemurrageCheck = async (user_id, ctx) => {
  if (!user_id) return
  try {
    let ret = await exports.applyCustomerBlacklist(user_id, { apply: true, ctx: ctx })
    if (ret.action === 'blacklist' || ret.action === 'release') {
      logger.info('[blacklist] auto ' + ret.action + ' ' + user_id + ' rule=' + (ret.reasonCode || '-') + '(' + (exports.getBlacklistRuleName(ret.reasonCode) || '-') + ') order=' + (ret.order || '') + ' settled=' + ret.settled + ' blWaived=' + (ret.waived || 0))
    }
    // 解除后同步复核共用同一票箱的关联客户：
    // 开收据时票据按箱的当前归属客户落库（收货人），而箱可能仍挂在代理名下被锁着，
    // 单看一个客户永远解不掉另一边。
    if (ret.action === 'release') {
      let operator = (ctx && (ctx.operator_id || ctx.operator_name))
        ? { user_id: ctx.operator_id || null, user_name: ctx.operator_name || null }
        : null
      ret.related = await syncReleaseRelated(user_id, null, operator)
      if (ret.related.length > 0) {
        logger.info('[blacklist] related-check ' + user_id + ' -> ' + JSON.stringify(ret.related))
      }
    }
    return ret
  } catch (error) {
    logger.error('[blacklist] importDemurrageCheck failed ' + user_id + ' : ' + error.stack)
  }
}

/**
 * 全量对账兜底：每日按客户扫描一遍，收敛所有“该拉黑却没拉黑 / 该解除却没解除”的客户。
 * 之所以需要它：单箱事件触发（EDI 收箱、开票、收据）都是一次性的，
 * 一旦某个触发点因为条件不满足而跳过，后续就没有任何补判机会。
 * @param {Object} options { apply: true 才写库，默认只做 dry-run 打日志 }
 */
exports.autoBlacklistSweep = async options => {
  let apply = !!(options && options.apply)
  let stats = { scanned: 0, blacklisted: 0, released: 0, kept: 0, manual_skip: 0, errors: 0, rules: {}, bl_waived: 0, bl_waived_amount: 0 }
  let startedAt = Date.now()

  // 候选客户：有超期费可能性的箱 / 未收据的修箱费 / 未收据的异常票 / 当前处于黑名单的客户
  let queryStr = `
    SELECT DISTINCT invoice_containers_customer_id AS user_id FROM tbl_zhongtan_invoice_containers
    WHERE state = '1' AND invoice_containers_customer_id IS NOT NULL AND invoice_containers_customer_id <> ''
      AND ((invoice_containers_actually_return_overdue_amount + 0) > 0
        OR (invoice_containers_empty_return_overdue_amount + 0) > 0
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
  let customers = await model.simpleSelect(queryStr, [])
  customers = customers || []

  for (let c of customers) {
    stats.scanned++
    try {
      let ret = await exports.applyCustomerBlacklist(c.user_id, { apply: apply })
      let ruleName = BLACKLIST_RULE_NAME[ret.reasonCode]
      if (ruleName) stats.rules[ruleName] = (stats.rules[ruleName] || 0) + 1
      if (ret.action === 'blacklist') {
        stats.blacklisted++
        logger.info('[blacklist-sweep] ' + (apply ? '' : '[dry-run] ') + 'blacklist ' + c.user_id + ' rule=' + (ret.reasonCode || '-') + '(' + (ruleName || '-') + ') order=' + ret.order)
      } else if (ret.action === 'release') {
        stats.released++
        logger.info('[blacklist-sweep] ' + (apply ? '' : '[dry-run] ') + 'release ' + c.user_id + ' rule=' + (ruleName || 'SETTLED'))
      } else if (ret.action === 'keep') {
        stats.kept++
        if (ret.waived) {
          stats.bl_waived++
          stats.bl_waived_amount = Math.round((stats.bl_waived_amount + (ret.waivedTotal || 0)) * 100) / 100
        }
        logger.info('[blacklist-sweep] ' + (apply ? '' : '[dry-run] ') + 'keep ' + c.user_id + ' shouldBlacklist=' + ret.shouldBlacklist + ' settled=' + ret.settled + ' unpaid=' + ret.unpaid + ' blWaived=' + (ret.waived || 0) + ' rule=' + (ruleName || '-'))
      } else if (ret.action === 'manual_skip') {
        stats.manual_skip++
      }
    } catch (error) {
      stats.errors++
      logger.error('[blacklist-sweep] error ' + c.user_id + ' : ' + error.stack)
    }
  }

  stats.elapsed_ms = Date.now() - startedAt
  stats.apply = apply
  logger.info('[blacklist-sweep] finished ' + JSON.stringify(stats))
  return stats
}

exports.uploadAct = async req => {
  let fileInfo = await common.fileSaveTemp(req)
  let user = req.user
  let iu = await tb_uploadfile.findOne({
        where: {
          api_name: 'CustomerServer_temporary',
          uploadfile_name: fileInfo.name,
          state: GLBConfig.ENABLE,
        }
      });
  if(iu) {
    return common.error('import_16')
  } else {
    await tb_uploadfile.create({
      api_name: 'CustomerServer_temporary',
      user_id: user.user_id,
      uploadfile_index1: '0',
      uploadfile_name: fileInfo.name,
      uploadfile_url: fileInfo.path
    })
  }
  return common.success(fileInfo)
}

exports.removeAttachmentAct = async req => {
  let doc = common.docValidate(req)
  let modiuser = await tb_user.findOne({
    where: {
      user_id: doc.user_id,
      state: GLBConfig.ENABLE
    }
  })
  if(modiuser) {
    modiuser.user_attachment = _.remove(modiuser.user_attachment, doc.atta_path)
    await modiuser.save()
    return common.success(modiuser)
  }
  return common.success()
}
