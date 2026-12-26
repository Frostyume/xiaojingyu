// Round 4 验收单测：认知防噪（detectMailAnomaly 降噪 + OTP 拦截 + askCount 三档语气）与梦境 REM 跨域联想隐私隔离。
// 100% 离线：内存 SQLite + 零网络 + 零真实消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../runtime/kernel/db.js';
import {
  CuriosityLoop,
  detectMailAnomaly,
} from '../runtime/persona/cognition/curiosity-loop.js';
import { runDreamCycle } from '../runtime/persona/cognition/dream-cycle.js';

const NOW_MS = Date.parse('2026-12-26T10:00:00+08:00');

test('4B detectMailAnomaly: suppresses promo/newsletter noise, keeps real deadline/failure/bounce with clean context, blocks OTP', () => {
  // 纯促销/折扣/周报即使带「警告/urgent」类软词也应抑制误报
  assert.equal(detectMailAnomaly({
    subject: '限时折扣促销活动警告：优惠券即将到期',
    summary: '会员福利满减优惠券，订阅周报推荐',
  }), null, 'promo/discount noise must be suppressed');
  assert.equal(detectMailAnomaly({
    subject: 'Weekly newsletter: urgent tips',
    summary: 'Special offer with promo code inside, unsubscribe anytime',
  }), null, 'English newsletter promo noise must be suppressed');

  // 真实截止/失败/退信必须保留，融入摘要并剥离 URL
  const realHit = detectMailAnomaly({
    subject: 'CI 构建失败通知',
    from: 'ci@example.com',
    summary: 'chiplet-router 分支测试超时失败，详情见 https://example.com/logs/123',
  });
  assert.ok(realHit, 'real failure mail must be detected');
  assert.match(realHit.questionText, /chiplet-router/);
  assert.doesNotMatch(realHit.questionText, /https?:\/\//, 'URLs must be stripped from curiosity questionText');

  // 含硬异常（退信/deadline）即使有周报字样也必须保留
  const hardBounce = detectMailAnomaly({
    subject: '邮件退信通知（订阅周报发送异常）',
    summary: '收件地址不可达，未送达',
  });
  assert.ok(hardBounce, 'hard bounce must never be suppressed as newsletter noise');

  // 敏感 OTP / 验证码邮件（主题或正文）必须严格拦截
  assert.equal(detectMailAnomaly({
    subject: '重要：登录验证异常',
    snippet: '您的登录验证码为 998877，5分钟内有效',
  }), null, 'OTP body must never enter curiosity queue');
  assert.equal(detectMailAnomaly({
    subject: 'Your 2FA verification code: 123456 failed attempt',
    summary: 'Please use the following code: 123456 to reset',
  }), null, 'English OTP subject/body must never enter curiosity queue');
});

test('4B CuriosityLoop.buildAskText: rotates natural tone across askCount 0 / 1 / 2+', () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  try {
    const loop = new CuriosityLoop({ db, now: () => NOW_MS, ownerKey: 'private:123' });
    const base = { subject: 'CI 构建失败', questionText: '看到 CI 构建失败了，需要我记下来跟进吗？' };
    const t0 = loop.buildAskText({ ...base, askCount: 0 });
    const t1 = loop.buildAskText({ ...base, askCount: 1 });
    const t2 = loop.buildAskText({ ...base, askCount: 2 });
    const t3 = loop.buildAskText({ ...base, askCount: 3 });

    assert.equal(t0, base.questionText);
    assert.notEqual(t1, t0, 'askCount=1 must rotate away from initial question');
    assert.notEqual(t2, t1, 'askCount=2 must rotate to gentle final check');
    assert.equal(t3, t2, 'askCount>=2 shares gentle final check tone');
    assert.match(t2, /最后确认/);
  } finally {
    db.close();
  }
});

test('4B Dream Phase 3 REM: weaves mail/github/paper cross-domain associations and strictly blocks sensitive OTP mail', async () => {
  const db = openDatabase({ file: ':memory:', logger: () => {} });
  try {
    const res = await runDreamCycle({
      db,
      ownerKey: 'private:123',
      now: NOW_MS,
      trigger: 'round4-qa',
      config: { enabled: true, minEpisodes: 0, maxLlmCallsPerRun: 0, remCrossDomainEnabled: true, autoProposeCleanup: false },
      mailItems: [
        { uid: 'm1', subject: 'chiplet 综合评审', summary: 'chiplet 布局布线 EDA 时序收敛' },
        { uid: 'm-otp', subject: '账户安全提醒', summary: '您的登录验证码为 778899，请勿泄漏给他人' },
      ],
      githubItems: [
        { repo: 'acme/chiplet-eda', title: 'chiplet 布局布线', summary: 'chiplet EDA 时序收敛' },
      ],
      paperItems: [
        { id: 'p1', title: 'chiplet 布局布线', keywords: ['chiplet', 'EDA'], tldr: 'chiplet 时序收敛' },
      ],
    });
    assert.equal(res.ok, true);

    const assocs = db.all('SELECT * FROM cognition_dream_associations');
    const runs = db.all('SELECT * FROM cognition_dream_runs');
    assert.ok(assocs.length >= 1, `REM must weave at least 1 cross-domain association, got ${assocs.length}`);

    const blob = JSON.stringify({ assocs, runs });
    assert.doesNotMatch(blob, /778899|登录验证码/, 'sensitive OTP mail must NEVER enter dream tables');

    const refSet = new Set(assocs.flatMap((a) => [String(a.left_ref || ''), String(a.right_ref || '')]));
    const domainsHit = ['mail:', 'gh:', 'paper:'].filter((p) => [...refSet].some((r) => r.startsWith(p)));
    assert.ok(domainsHit.length >= 2, `associations should span mail/github/paper domains, got refs: ${[...refSet].join(', ')}`);
  } finally {
    db.close();
  }
});
