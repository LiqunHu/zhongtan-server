const db = require('../../app/db')
// EDI 邮箱增量游标：记录 UIDVALIDITY 与已处理到的最大 UID

module.exports = db.defineModel('tbl_zhongtan_edi_mail_cursor', {
  edi_mail_cursor_id: {
    type: db.IDNO,
    autoIncrement: true,
    primaryKey: true
  },
  cursor_mailbox: {
    // 邮箱地址
    type: db.STRING(50),
    defaultValue: '',
    allowNull: false
  },
  cursor_uidvalidity: {
    type: db.BIGINT,
    defaultValue: 0,
    allowNull: false
  },
  cursor_last_uid: {
    type: db.BIGINT,
    defaultValue: 0,
    allowNull: false
  },
  cursor_last_run_time: {
    type: db.DATE,
    allowNull: true
  }
})
