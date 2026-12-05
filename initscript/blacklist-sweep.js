/**
 * 黑名单收敛任务（一次性/可重复执行）
 *
 * 用途：部署修复后立刻把历史上漏掉的客户收敛掉，之后每天 02:30 由 scheduled job 自动执行。
 * 不是手工改 SQL：走的就是系统同一套判定逻辑（CustomerServer.evaluateCustomerBlacklist）。
 *
 * 用法（在项目根目录执行）：
 *   node initscript/blacklist-sweep.js            # dry-run，只打印将要做什么
 *   node initscript/blacklist-sweep.js --apply    # 真正写库
 *   node initscript/blacklist-sweep.js --id=<user_id>   # 只处理单个客户（排查用）
 */
const customer_srv = require('../services/zhongtan/configuration/CustomerServer')

const parseArgs = () => {
  const out = {}
  process.argv.slice(2).forEach(a => {
    const m = a.match(/^--(\w+)=?(.*)$/)
    if (m) out[m[1]] = m[2] === '' ? true : m[2]
  })
  return out
}

;(async () => {
  const args = parseArgs()
  const apply = !!args.apply

  try {
    if (args.id) {
      const ev = await customer_srv.evaluateCustomerBlacklist(args.id)
      if (!ev) {
        console.log('客户不存在或已停用:', args.id)
        process.exit(0)
      }
      console.log('客户:', ev.user.user_name, '| user_blacklist =', ev.user.user_blacklist, '| blacklist_from =', ev.user.blacklist_from, '| order =', ev.user.blacklist_order)
      console.log('判定 shouldBlacklist =', ev.shouldBlacklist, '| 规则 =', ev.reasonCode, '(' + (customer_srv.getBlacklistRuleName(ev.reasonCode) || '-') + ')', '| order =', ev.order, '| settled =', ev.settled, '| 未付 =', ev.totalUnpaid)
      console.log('明细:', JSON.stringify(ev.details, null, 2))
      const ret = await customer_srv.applyCustomerBlacklist(args.id, { apply: apply })
      console.log('执行结果:', JSON.stringify(ret), apply ? '(已写库)' : '(dry-run，未写库)')
      process.exit(0)
    }

    console.log('=== blacklist sweep 开始 ===', apply ? 'APPLY' : 'DRY-RUN')
    const stats = await customer_srv.autoBlacklistSweep({ apply: apply })
    console.log('=== 统计 ===')
    console.log(JSON.stringify(stats, null, 2))
    process.exit(0)
  } catch (error) {
    console.error(error)
    process.exit(0)
  }
})()
