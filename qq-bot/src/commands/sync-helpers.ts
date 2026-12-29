export function stageLabel(stage?: string | null, status?: string): string {
  const s = (stage || status || '').toLowerCase();
  if (s.includes('login')) {
    return '⏳ 正在连接机台登录…';
  }
  if (s.includes('fetch') || s.includes('music')) {
    return '⏳ 正在拉取机台成绩…';
  }
  if (s.includes('logout') || s.includes('clean')) {
    return '⏳ 正在安全登出机台…';
  }
  if (s.includes('persist') || s.includes('save')) {
    return '⏳ 正在保存成绩…';
  }
  if (s.includes('wait') && s.includes('friend')) {
    return '⏳ 等待同意好友申请…';
  }
  if (s.includes('scrap') || s.includes('running') || s.includes('processing')) {
    return '⏳ 正在抓取 DXNet 成绩…';
  }
  return '⏳ 已提交排队，等待执行…';
}

export function isWaitingFriend(stage?: string | null, status?: string): boolean {
  const statusLower = (status ?? '').toLowerCase();
  const stageLower = (stage ?? '').toLowerCase();
  return (
    (statusLower.includes('wait') && statusLower.includes('friend')) ||
    (stageLower.includes('wait') && stageLower.includes('friend'))
  );
}
