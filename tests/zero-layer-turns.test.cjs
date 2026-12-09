const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: flush, setTimeout: wait } = require('node:timers/promises');
const { installZeroLayerTurns, prepareZeroLayerDiceInput, usesZeroLayerSend } = require('../src/骰子系统/zero-layer-turns.ts');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

test('普通聊天、待确认候选和初始化期间继续按宿主消息结算', () => {
  for (const mode of ['ordinary', 'unconfirmed', 'swipe-unconfirmed']) {
    assert.equal(usesZeroLayerSend(true, () => mode), false);
  }
  assert.equal(usesZeroLayerSend(false, () => { throw new Error('宿主未就绪'); }), false);
  assert.equal(usesZeroLayerSend(true, () => 'zero-layer'), true);
});

test('实际钱包同时持久化余额与逻辑回执，重开和跨回合重播不重复发奖', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/骰子系统/index.ts'), 'utf8');
  const start = source.indexOf('  const settleGachaFortuneForMessage =');
  const end = source.indexOf('  const flushGachaHeartbeatProgress =', start);
  assert.ok(start >= 0 && end > start);
  const script = ts.transpileModule(source.slice(start, end) + '\nsettleGachaFortuneForMessage;',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let stored = { wallet: { fortune: 0 }, inputStats: { pendingCharCarry: 0, totalTypedMessages: 0,
    totalTypedChars: 0, settledZeroLayerTurns: [], lastSettledMessageId: '' } };
  let writable = false;
  let physicalInputs = 0;
  const open = () => vm.runInNewContext(script, {
    getGachaState: () => structuredClone(stored), touchGachaActivity: state => state,
    saveStoredGachaStateSnapshot: state => { if (writable) stored = structuredClone(state); return writable; },
    normalizeGachaMessageId: id => String(id ?? ''), consumePendingHumanInputSnapshot: () => { physicalInputs++; return '普通'; },
    getGachaChatMessageText: () => '', buildGachaSettlementKey: id => 'id:' + id,
    countUnicodeCharacters: text => Array.from(text).length, stripSystemInjectedContent: text => text,
    GACHA_CHARS_PER_FORTUNE: 100, GACHA_MESSAGE_REWARD: 2,
    recordGachaFortuneGain() {}, refreshGachaVisualization() {},
  });
  const turn = { receipt: 'first-turn', input: '测试' };
  assert.equal(open()(undefined, turn), false);
  assert.equal(stored.inputStats.totalTypedMessages, 0);
  writable = true;
  assert.equal(open()(undefined, turn), true);
  assert.equal(open()(undefined, { ...turn, receipt: 'second-turn' }), true);
  assert.equal(open()(undefined, turn), true);
  assert.equal(physicalInputs, 0);
  assert.equal(open()(5), true);
  assert.equal(open()(5), true);
  assert.equal(stored.inputStats.totalTypedMessages, 3);
  assert.equal(stored.inputStats.totalTypedChars, 6);
  assert.equal(stored.wallet.fortune, 6);
});

function fixture(save = () => true, onScopeChanged) {
  const turns = new Map();
  const receipts = [];
  const errors = [];
  let branch = 'a';
  let head = 'original';
  let transform;
  let changed;
  const notice = kind => ({ kind, sessionId: 'session', branchId: branch, headTurnId: head });
  const api = {
    registerZeroLayerInputTransform(fn) { transform = fn; return () => { transform = null; }; },
    zeroLayer: {
      subscribe(fn) { changed = fn; fn(notice('snapshot')); return () => { changed = null; }; },
      async readHistory({ turnId }) { return { ok: true, value: { items: [turns.get(turnId)] } }; },
    },
  };
  const bridge = installZeroLayerTurns(api, raw => raw + ' (骰文)', (...args) => {
    if (!save(...args)) return false;
    receipts.push(args);
    return true;
  }, err => errors.push(err), onScopeChanged);
  return {
    api, bridge, receipts, errors,
    input: (raw, activeBranchId = branch) => transform({ sessionId: 'session', activeBranchId, raw }),
    notify: () => changed(notice('changed')),
    moveBranch() { changed(notice('scope-invalidated')); branch = 'b'; },
    moveHead(id, parent, input) {
      head = id;
      turns.set(id, { turnId: id, parentTurnId: parent, input,
        userRef: { kind: 'logical', role: 'user', turnId: id, branchId: branch, sessionId: 'session' } });
      changed(notice('changed'));
    },
    released: () => !transform && !changed,
  };
}

test('opening history, preparing input and cancelling a request have no settlement', async () => {
  const f = fixture();
  assert.equal(f.input('hello'), 'hello (骰文)');
  f.notify();
  await flush();
  assert.deepEqual(f.receipts, []);
  assert.throws(() => f.input('stale', 'other'), /分支/);
  f.bridge.dispose();
  assert.ok(f.released());
});

test('only published child turns settle, including rapid consecutive sends with identical input', async () => {
  const f = fixture();
  f.bridge.observe();
  f.moveHead('1', 'original', '同一句');
  f.notify();
  f.moveHead('2', '1', '同一句');
  await flush();
  f.moveHead('1', 'original', '同一句'); // rewind, not publication
  await flush();
  assert.deepEqual(f.receipts, ['1', '2'].map(id => [JSON.stringify(['session', 'a', id]), '同一句']));
  assert.deepEqual(f.errors, []);
});

test('invalidating a branch during history read discards the old result and seeds the new head', async () => {
  const f = fixture();
  let done;
  const original = f.api.zeroLayer.readHistory;
  f.api.zeroLayer.readHistory = async query => {
    const result = await original(query);
    await new Promise(resolve => { done = resolve; });
    return result;
  };
  f.bridge.observe();
  f.moveHead('1', 'original', 'old');
  await flush();
  f.moveBranch();
  f.input('next');
  done();
  await flush();
  assert.deepEqual(f.receipts, []);
  f.api.zeroLayer.readHistory = original;
  f.moveHead('2', '1', 'new');
  await flush();
  assert.deepEqual(f.receipts, [[JSON.stringify(['session', 'b', '2']), 'new']]);
});

test('回读暂时失败时保留同分支队首，按发布顺序重试', async () => {
  const f = fixture();
  const original = f.api.zeroLayer.readHistory;
  let fail = true;
  f.api.zeroLayer.readHistory = query => {
    if (fail) { fail = false; return { ok: false, error: { message: '读取尚未就绪' } }; }
    return original(query);
  };
  f.bridge.observe();
  f.moveHead('1', 'original', '第一回合');
  f.moveHead('2', '1', '第二回合');
  await flush();
  assert.deepEqual(f.receipts, []);
  await wait(200);
  assert.deepEqual(f.receipts.map(receipt => receipt[1]), ['第一回合', '第二回合']);
});

test('存储三次失败后暂停，同分支下次通知重试成功只记一次', async () => {
  let writable = false;
  let attempts = 0;
  const f = fixture(() => { attempts++; return writable; });
  f.bridge.observe();
  f.moveHead('1', 'original', '待入账');
  await wait(570);
  assert.equal(attempts, 3);
  assert.equal(f.receipts.length, 0);
  writable = true;
  f.notify();
  f.notify();
  await flush();
  assert.equal(attempts, 4);
  assert.equal(f.receipts.length, 1);
});

test('切换分支撤销尚未落盘的回合及其重试', async () => {
  let writable = false;
  const f = fixture(() => writable);
  f.bridge.observe();
  f.moveHead('1', 'original', '旧分支');
  await flush();
  f.moveBranch();
  f.input('新分支');
  writable = true;
  await wait(180);
  assert.equal(f.receipts.length, 0);
});

test('进入或离开逻辑分支时撤销旧确认，每次表格刷新保留当前输入', async () => {
  let revoked = 0;
  const f = fixture(() => true, () => { revoked++; });
  f.bridge.observe();
  f.input('A');
  f.bridge.observe();
  f.notify();
  assert.equal(revoked, 1);
  f.moveBranch();
  assert.equal(revoked, 2);
  f.input('B');
  assert.equal(revoked, 3);
});

test('preserves existing dice, skips empty drafts and inserts a single roll into the submitted input', () => {
  let count = 0;
  const withRoll = raw => prepareZeroLayerDiceInput(raw, text => text.includes('<meta:检定结果>'),
    () => { count++; return '<meta:检定结果>12</meta:检定结果>'; });
  const source = '<本轮用户输入>探索</本轮用户输入>';
  const result = withRoll(source);
  assert.equal(result, '<本轮用户输入>探索 <meta:检定结果>12</meta:检定结果></本轮用户输入>');
  assert.equal(withRoll(result), result);
  assert.equal(withRoll('  '), '  ');
  assert.throws(() => withRoll('搜索 [投骰结果已隐藏]'), /占位符/);
  assert.equal(count, 1);
  assert.equal(prepareZeroLayerDiceInput('探索', () => false, () => null), '探索');
});
