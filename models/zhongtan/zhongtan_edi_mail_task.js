const db = require('../../app/db')
// EDI 邮件处理任务表：以 (mail_uid + 附件名) 为幂等键，一封邮件的每个附件一行

module.exports = db.defineModel('tbl_zhongtan_edi_mail_task', {
  edi_mail_task_id: {
    type: db.IDNO,
    autoIncrement: true,
    primaryKey: true
  },
  task_mail_uid: {
    // IMAP UID
    type: db.BIGINT,
    defaultValue: 0,
    allowNull: false
  },
  task_mail_uidvalidity: {
    // IMAP UIDVALIDITY
    type: db.BIGINT,
    defaultValue: 0,
    allowNull: false
  },
  task_message_id: {
    // Message-ID
    type: db.STRING(200),
    defaultValue: '',
    allowNull: false
  },
  task_attachment_name: {
    // 附件名
    type: db.STRING(255),
    defaultValue: '',
    allowNull: false
  },
  task_send_from: {
    // 发件人
    type: db.STRING(100),
    defaultValue: '',
    allowNull: false
  },
  task_send_subject: {
    // 主题
    type: db.STRING(255),
    defaultValue: '',
    allowNull: false
  },
  task_receive_time: {
    // 收信时间
    type: db.STRING(50),
    defaultValue: '',
    allowNull: false
  },
  task_depot_name: {
    // 匹配到的堆场
    type: db.STRING(20),
    defaultValue: '',
    allowNull: false
  },
  task_edi_type: {
    // 邮件首个事件的类别 34: 进场, 36: 出场, 44: 卸船, 46：装船
    type: db.STRING(2),
    defaultValue: '',
    allowNull: false
  },
  task_status: {
    // 0 处理中 1 成功 2 失败 3 未匹配堆场 4 部分待匹配 5 忽略(非EDI)
    type: db.STRING(2),
    defaultValue: '0',
    allowNull: false
  },
  task_error: {
    // 失败原因
    type: db.STRING(500),
    defaultValue: '',
    allowNull: false
  },
  task_event_total: {
    // 解析出的事件数
    type: db.INTEGER,
    defaultValue: 0,
    allowNull: false
  },
  task_event_ok: {
    // 成功写入的事件数
    type: db.INTEGER,
    defaultValue: 0,
    allowNull: false
  },
  task_event_pending: {
    // 进入待匹配池的事件数
    type: db.INTEGER,
    defaultValue: 0,
    allowNull: false
  },
  task_retry_count: {
    // 重试次数
    type: db.INTEGER,
    defaultValue: 0,
    allowNull: false
  },
  task_process_time: {
    // 处理完成时间
    type: db.DATE,
    allowNull: true
  }
}, {
  indexes: [
    {
      unique: true,
      fields: ['task_mail_uid', 'task_attachment_name']
    }
  ]
})
