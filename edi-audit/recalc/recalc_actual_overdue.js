/**
 * 存量补算：EDI 还箱日已写入、但“实际口径”超期天数/费用缺失或未跟上的箱子
 *
 * 背景：2026-11-30 之前 EdiMail.js 34 分支在“已开票/已出收据”时只补日期不重算金额，
 *       导致 actually_return_overdue_days/amount 停在旧日期或为空。
 *       代码已改为“EDI 到达即算实际口径”，本脚本补历史。
 *
 * 只写 actually_* （实际口径），不动 empty_* （开票口径），避免直接改账；
 * 已开票且与实际口径不一致时，置 empty_return_edit_flg=1 提示红冲重开。
 *
 * 用法：
 *   node recalc_actual_overdue.js dry    # 只读，输出差异清单
 *   node recalc_actual_overdue.js run    # 实际写入
 */
process.chdir('/home/zhongtan/zhongtan-server')
const ROOT = '/home/zhongtan/zhongtan-server'
const model = require(ROOT + '/app/model')
const cal_config_srv = require(ROOT + '/services/zhongtan/equipment/OverdueCalculationConfigServer')
const GLBConfig = require(ROOT + '/util/GLBConfig')
const fs = require('fs')

const MODE = process.argv[2] === 'run' ? 'run' : 'dry'
// 只处理该年份及以后的还箱记录；更早的历史属于人工口径时代，且有脏数据（如还箱日早于卸船日），不自动改写
const SINCE_YEAR = parseInt(process.argv[3] || '2025')
const OUT = '/tmp/recalc_actual_' + MODE + '.json'

const CAND_SQL = `
  select c.invoice_containers_id id, c.invoice_containers_no no, c.invoice_containers_bl bl,
         c.invoice_containers_size size,
         c.invoice_containers_edi_discharge_date edi_dis,
         c.invoice_containers_actually_return_date act_ret,
         c.invoice_containers_actually_return_overdue_days act_days,
         c.invoice_containers_actually_return_overdue_amount act_amt,
         c.invoice_containers_empty_return_date emp_ret,
         c.invoice_containers_empty_return_overdue_days emp_days,
         c.invoice_containers_empty_return_overdue_amount emp_amt,
         c.invoice_containers_empty_return_overdue_free_days free_days,
         c.invoice_containers_empty_return_invoice_date inv_date,
         c.invoice_containers_empty_return_receipt_date rec_date,
         c.invoice_containers_empty_return_edit_flg edit_flg,
         b.invoice_masterbi_cargo_type cargo_type, b.invoice_masterbi_destination dest,
         v.invoice_vessel_ata ata
  from tbl_zhongtan_invoice_containers c
  left join tbl_zhongtan_invoice_masterbl b
         on b.invoice_vessel_id = c.invoice_vessel_id
        and b.invoice_masterbi_bl = c.invoice_containers_bl
        and b.state = '1'
  left join tbl_zhongtan_invoice_vessel v on v.invoice_vessel_id = c.invoice_vessel_id
  where c.state = '1'
    and c.invoice_containers_edi_return_source = 'EDI'
    and ifnull(c.invoice_containers_actually_return_date,'') <> ''
    and ( ifnull(c.invoice_containers_actually_return_overdue_days,'') = ''
          or ( ifnull(c.invoice_containers_empty_return_date,'') <> ''
               and c.invoice_containers_empty_return_date <> c.invoice_containers_actually_return_date ) )
  order by c.invoice_containers_id
`

const s = v => (v === null || v === undefined) ? '' : String(v).trim()

async function main() {
  console.log('[recalc] mode=' + MODE)
  const rows = await model.simpleSelect(CAND_SQL, [])
  console.log('[recalc] 候选 ' + rows.length + ' 条')

  const stats = { total: rows.length, calc: 0, changed: 0, same: 0, noRule: 0, noDate: 0, noBl: 0, error: 0, updated: 0, flagSet: 0, skippedOld: 0 }
  const diffs = []
  const skipped = []
  const freeCache = {}

  for (const r of rows) {
    try {
      // 年份过滤：还箱日 DD/MM/YYYY
      const parts = s(r.act_ret).split('/')
      const yr = parts.length === 3 ? parseInt(parts[2]) : 0
      if (!yr || yr < SINCE_YEAR) {
        stats.skippedOld++
        skipped.push({ id: r.id, no: r.no, edi_discharge: s(r.edi_dis), act_return: s(r.act_ret), old_days: s(r.act_days), old_amount: s(r.act_amt), emp_days: s(r.emp_days), emp_amount: s(r.emp_amt) })
        continue
      }
      if (!r.cargo_type || !r.dest) { stats.noBl++; continue }
      let dischargeDate = s(r.ata)
      if (s(r.edi_dis)) dischargeDate = s(r.edi_dis)
      if (!dischargeDate || !s(r.act_ret)) { stats.noDate++; continue }

      const blNo = s(r.bl)
      let carrier = 'COSCO'
      if (blNo.indexOf('COS') >= 0) carrier = 'COSCO'
      else if (blNo.indexOf('OOLU') >= 0) carrier = 'OOCL'

      const port = s(r.dest).substring(0, 2)

      let freeDays = 0
      if (s(r.free_days)) {
        freeDays = parseInt(r.free_days)
      } else {
        const ck = [r.cargo_type, port, carrier, s(r.size), dischargeDate].join('|')
        if (freeCache[ck] === undefined) {
          freeCache[ck] = await cal_config_srv.queryContainerFreeDays(r.cargo_type, port, carrier, s(r.size), dischargeDate)
        }
        freeDays = freeCache[ck]
      }

      const res = await cal_config_srv.demurrageCalculation(
        freeDays, dischargeDate, s(r.act_ret),
        r.cargo_type, port, carrier, s(r.size), s(r.ata)
      )
      if (!res || res.diff_days === -1) { stats.noRule++; continue }
      stats.calc++

      const oldDays = s(r.act_days)
      const oldAmt = s(r.act_amt)
      const newDays = String(res.overdue_days)
      const newAmt = String(res.overdue_amount)
      if (oldDays === newDays && oldAmt === newAmt) { stats.same++; continue }

      stats.changed++
      const invoiced = !!(s(r.inv_date) || s(r.rec_date))
      const needFlag = invoiced && (s(r.emp_days) !== newDays || s(r.emp_amt) !== newAmt) && s(r.edit_flg) !== '1'
      diffs.push({
        id: r.id, no: r.no, bl: blNo,
        edi_discharge: dischargeDate, act_return: s(r.act_ret), emp_return: s(r.emp_ret),
        free_days: freeDays,
        old_days: oldDays, new_days: newDays,
        old_amount: oldAmt, new_amount: newAmt,
        emp_days: s(r.emp_days), emp_amount: s(r.emp_amt),
        invoiced: invoiced, need_flag: needFlag
      })

      if (MODE === 'run') {
        const patch = {
          invoice_containers_actually_return_overdue_days: newDays,
          invoice_containers_actually_return_overdue_amount: newAmt
        }
        if (needFlag) patch.invoice_containers_empty_return_edit_flg = GLBConfig.ENABLE
        await model.zhongtan_invoice_containers.update(patch, { where: { invoice_containers_id: r.id } })
        stats.updated++
        if (needFlag) stats.flagSet++
      }
    } catch (e) {
      stats.error++
      console.error('[recalc] 失败 id=' + r.id + ' no=' + r.no + ' ' + e.message)
    }
  }

  fs.writeFileSync(OUT, JSON.stringify({ mode: MODE, since_year: SINCE_YEAR, stats: stats, diffs: diffs, skipped: skipped }, null, 2))
  console.log('[recalc] stats=' + JSON.stringify(stats))
  console.log('[recalc] 明细写入 ' + OUT)
  if (diffs.length) {
    console.log('[recalc] 样本前 10 条：')
    diffs.slice(0, 10).forEach(d => {
      console.log('  ' + d.no + ' 卸船' + d.edi_discharge + ' 实际还箱' + d.act_return
        + ' 免箱' + d.free_days + ' | 天数 ' + (d.old_days || 'NULL') + '→' + d.new_days
        + ' 金额 ' + (d.old_amount || 'NULL') + '→' + d.new_amount
        + ' | 开票天数' + (d.emp_days || '-') + ' 已开票=' + d.invoiced)
    })
  }
  process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
