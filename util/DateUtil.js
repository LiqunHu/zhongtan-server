const moment = require('moment')

// 日期字段在库里都是 varchar，历史上混着 DD/MM/YYYY、YYYY-MM-DD 等写法；
// 更要紧的是存在字面量 "Invalid date"——上游把非法日期 moment(...).format() 之后
// 直接落库，这类值必须先当空处理，否则每次解析都会被 moment 打一条废弃告警和整条调用栈
const DIRTY_DATE_VALUES = ['invalid date', 'invalid', 'null', 'undefined', 'nan',
  '0000-00-00', '0000/00/00', '00/00/0000', '00000000']

const DATE_FORMATS = ['DD/MM/YYYY', 'YYYY-MM-DD', 'YYYY/MM/DD', 'DD-MM-YYYY', 'DD/MM/YY', 'YYYY-MM-DD HH:mm:ss']

const isDirtyDate = v => {
  if (v === null || v === undefined) {
    return true
  }
  let s = String(v).trim()
  if (!s) {
    return true
  }
  return DIRTY_DATE_VALUES.indexOf(s.toLowerCase()) >= 0
}

// 解析成 moment，解析不出来返回 null（调用方按“没有这个日期”处理）
const parseDateValue = v => {
  if (!v) return null
  if (moment.isMoment(v)) return v.isValid() ? v.clone() : null
  // Date 对象直接交给 moment，别先 String() 成 "Thu Dec 10 2026 ..." 再回解析
  if (v instanceof Date) {
    let d = moment(v)
    return d.isValid() ? d : null
  }
  if (isDirtyDate(v)) return null
  let s = String(v).trim()
  for (let f of DATE_FORMATS) {
    let m = moment(s, f, true)
    if (m.isValid()) return m
  }
  // 兜底只接原生 Date.parse 认识的写法：moment(s) 对完全无法识别的字符串
  // 会打废弃告警并打印调用栈，而且结果一定是 invalid
  if (isNaN(Date.parse(s))) return null
  let m = moment(s)
  return m.isValid() ? m : null
}

// 可以落库的日期字符串：能解析的原样返回，其余一律当空
const normalizeDate = v => {
  if (isDirtyDate(v)) return ''
  let m = parseDateValue(v)
  return m ? String(v).trim() : ''
}

// 格式化落库用：非法值返回空串，绝不产出 "Invalid date" 这种字符串
const formatDate = (v, format) => {
  let m = moment.isMoment(v) ? v : parseDateValue(v)
  if (!m || !m.isValid()) return ''
  return m.format(format || 'DD/MM/YYYY')
}

module.exports = {
  DIRTY_DATE_VALUES: DIRTY_DATE_VALUES,
  isDirtyDate: isDirtyDate,
  parseDateValue: parseDateValue,
  normalizeDate: normalizeDate,
  formatDate: formatDate
}