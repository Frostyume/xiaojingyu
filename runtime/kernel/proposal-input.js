// Route private approvals locally. Detection is intentionally broader than consent.
const compact = value => typeof value === 'string' ? value.normalize('NFKC')
  .replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '') : '';

export function proposalAccessCommand(value) {
  return /^[\p{P}\p{S}]*(?:授权|撤销)单次审批/u.test(compact(value));
}

export function trackAccessCommand(value) {
  return /(?:授权|撤销)项目跟进/u.test(compact(value).replace(/[\p{P}\p{S}]/gu, ''));
}

export function privateProposalInput(value, dialog = false) {
  const text = compact(value);
  const words = text.replace(/[\p{P}\p{S}]/gu, '');
  // The legacy dialog check is also used to decode stored private memories.
  // Extend routing only; do not invalidate already encrypted records.
  if (!dialog && (trackAccessCommand(value) || /已授权此DSH页面确认一次项目跟进/u.test(words))) return true;
  return /单次审批|每日审批|待确认委托|确认委托|拒绝委托|撤销审批|授权审批|确认码|授权码/u.test(words) ||
    /^(?:\p{Nd}{6}|[a-f0-9]{12})$/iu.test(text) ||
    (dialog && /(?:^|[^0-9a-f])(?:\p{Nd}{6}|[0-9a-f]{12})(?![0-9a-f])|\/(?:confirm|approve)/iu.test(text));
}
