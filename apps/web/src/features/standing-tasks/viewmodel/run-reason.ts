const reasons: Record<string, string> = {
  owner_unavailable: '账号当前不可用。',
  stopped: '常事已停用。',
  task_paused: '常事已暂停。',
  delegation_changed: '常事委托已更新。',
  background_paused: '后台工作已暂停。',
  authority_changed: '来源或模型的授权已变更。',
  wechat_binding_changed: '微信绑定已变更。',
  slot_expired: '已超过本次定时运行的有效窗口，不会补跑。',
  trial_expired: '已超过本次试跑的有效窗口。',
  lease_expired: '本次运行未能在有效窗口内完成。',
  schedule_unavailable: '暂时无法读取排期规则。',
  budget_exhausted: '本次运行未获得所需的后台额度。',
  model_admission_failed: '未能启动模型核对。',
  read_sources_failed: '未能完成来源读取。',
  email_auth_failed: '个人邮箱认证失败，请检查授权码或重新连接。',
  email_timeout: '个人邮箱连接超时，本次未能完成核对。',
  email_tls_failed: '个人邮箱 TLS 证书校验失败，本次未能完成核对。',
  email_folder_unavailable: '已确认的个人邮箱文件夹不存在或无权读取。',
  email_connection_failed: '个人邮箱连接失败，暂不可核验。',
  email_blocked_address: '个人邮箱主机地址未通过安全校验。',
  email_protocol_error: '个人邮箱协议响应异常，本次未能完成核对。',
  model_failed: '模型未能完成这次核对。',
  accept_result_failed: '未能核验或保存这次结果。',
};

export function standingReasonLabel(code: string, kind: 'run' | 'delivery') {
  return Object.hasOwn(reasons, code)
    ? reasons[code]
    : `未提供可显示的${kind === 'run' ? '运行' : '投递'}原因。`;
}
