const db = require('../../app/db')
// EDI 待匹配池：码头/场站 EDI 先到、舱单或托单尚未录入时暂存，后续自动回填

module.exports = db.defineModel('tbl_zhongtan_edi_pending', {
  edi_pending_id: {
    type: db.IDNO,
    autoIncrement: true,
    primaryKey: true
  },
  pending_mail_uid: {
    type: db.BIGINT,
    defaultValue: 0,
    allowNull: false
  },
  pending_attachment_name: {
    type: db.STRING(255),
    defaultValue: '',
    allowNull: false
  },
  pending_depot_name: {
    type: db.STRING(20),
    defaultValue: '',
    allowNull: false
  },
  pending_is_wharf: {
    type: db.STRING(1),
    defaultValue: '0',
    allowNull: false
  },
  pending_edi_type: {
    // 34 进场 / 36 出场 / 44 卸船 / 46 装船
    type: db.STRING(2),
    defaultValue: '',
    allowNull: false
  },
  pending_container_no: {
    type: db.STRING(50),
    defaultValue: '',
    allowNull: false
  },
  pending_bl: {
    type: db.STRING(50),
    defaultValue: '',
    allowNull: false
  },
  pending_carrier: {
    type: db.STRING(20),
    defaultValue: '',
    allowNull: false
  },
  pending_edi_date: {
    // YYYYMMDDhhmm
    type: db.STRING(14),
    defaultValue: '',
    allowNull: false
  },
  pending_reason: {
    // 1 舱单未找到 2 箱未找到 3 托单未找到
    type: db.STRING(2),
    defaultValue: '',
    allowNull: false
  },
  status: {
    // 0 待处理 1 已回填 2 已忽略
    type: db.STRING(2),
    defaultValue: '0',
    allowNull: false
  },
  retry_count: {
    type: db.INTEGER,
    defaultValue: 0,
    allowNull: false
  },
  last_try_time: {
    type: db.DATE,
    allowNull: true
  },
  resolved_at: {
    type: db.DATE,
    allowNull: true
  }
})
