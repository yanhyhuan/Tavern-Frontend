const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');

function load(name) {
  const file = path.join(__dirname, '../src/骰子系统', name);
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = new Module(file, module);
  mod._compile(source, file);
  return mod.exports;
}
const { createTableModeObserver, inspectDatabaseTableAccess: inspect, requireWritableDatabaseTable: writable } = load('database-table-access.ts');
const { bindCrudWriteContext } = load('crud-write-guard.ts');
const identity = { version: 1, chatId: 'fixture', characterId: null, groupId: 'group', isolationKey: '' };
const ordinaryHost = () => ({ ...identity, chat: [{ mes: '合成候选', is_user: false }] });
function carrier(host) {
  // 只允许适配层检查字段存在性，读取内容即失败。
  Object.defineProperty(host.chat[0], '_acu_zero_layer_v1', { get() { throw new Error('禁止读取载体'); } });
}
const failure = code => Object.assign(new Error(code), { code });
const api = subscribe => ({ zeroLayer: { subscribe }, getTableHistoryContext: () => identity });

test('当前隔离槽无归档时候选共享表；有归档时核对正文，重复、缺失或未加载的候选保持只读', () => {
  const host = ordinaryHost();
  const floor = host.chat[0];
  Object.assign(floor, { swipe_id: 1, swipes: ['甲', '乙'], mes: '乙' });
  const db = api(() => { throw new Error('普通聊天无需订阅'); });
  assert.equal(inspect(db, host).mode, 'ordinary');
  const binding = { version: 2, activeBody: '甲', base: { 0: null }, activeFingerprint: 'fnv1a:a47be0cc',
    entries: [{ body: '甲', frames: {} }] };
  floor.TavernDB_ACU_NativeSwipeState = { other: binding };
  assert.equal(inspect(db, host).mode, 'ordinary');
  floor.TavernDB_ACU_NativeSwipeState[''] = binding;
  assert.equal(inspect(db, host).mode, 'swipe-unconfirmed');
  Object.assign(floor, { swipe_id: 0, mes: '甲' });
  assert.equal(inspect(db, host).mode, 'ordinary');
  floor.swipes[1] = '甲';
  assert.equal(inspect(db, host).mode, 'swipe-unconfirmed');
  floor.swipes[1] = '乙';
  floor.tt_swipe_cold = true;
  assert.equal(inspect(db, host).mode, 'swipe-unconfirmed');
  delete floor.tt_swipe_cold;
  assert.equal(inspect(db, { ...host, chatId: '另一个聊天' }).mode, 'unconfirmed');
});

test('单候选绑定核对数据库保存的槽和正文指纹；多候选还须对上存储修订', () => {
  const host = ordinaryHost();
  const db = { getTableHistoryContext: () => identity };
  const floor = host.chat[0];
  Object.assign(floor, { mes: '甲', swipe_id: 0, swipes: ['甲', '乙'],
    TavernDB_ACU_NativeSwipeState: { '': { version: 2, slot: 0, bodyFingerprint: 'fnv1a:45d6c3b5', head: 'r1' } },
    TavernDB_ACU_IsolatedData: JSON.stringify({ '': { storageFrame: { version: 2, logEntries: [], headRevision: 'r1' } } }),
  });
  assert.doesNotThrow(() => writable(db, host));
  Object.assign(floor, { swipe_id: 1, mes: '乙' });
  assert.throws(() => writable(db, host), /候选回复.*只读/);
  Object.assign(floor, { swipe_id: 0, mes: '甲' });
  floor.TavernDB_ACU_IsolatedData = { '': { storageFrame: { version: 2, logEntries: [], headRevision: 'r2' } } };
  assert.throws(() => writable(db, host), /候选回复.*只读/);
  floor.swipes = ['甲'];
  assert.doesNotThrow(() => writable(db, host));
});

test('旧 V1 归档核对当前隔离槽标签、各前序楼的指纹和可回滚基底', () => {
  const db = { getTableHistoryContext: () => identity };
  const tag = headRevision => ({ storageFrame: { version: 2, logEntries: [], headRevision } });
  const seed = { is_user: true, TavernDB_ACU_IsolatedData: { '': tag('r0'), other: tag('other') } };
  const active = tag('r-A');
  const archive = { version: 1, activeBody: '甲', prefixFingerprint: 'fnv1a:e179cf0e',
    entries: [{ body: '甲', tag: active }, { body: '乙', tag: tag('r-B') }] };
  const tail = { is_user: false, swipe_id: 0, swipes: ['甲', '乙'], mes: '甲',
    TavernDB_ACU_IsolatedData: JSON.stringify({ '': active }), TavernDB_ACU_NativeSwipeState: { '': archive } };
  const host = { ...identity, chat: [seed, tail] };
  assert.doesNotThrow(() => writable(db, host));
  for (const damage of [
    ([, floor]) => { floor.TavernDB_ACU_IsolatedData = { '': tag('r-B') }; },
    ([first]) => { first.TavernDB_ACU_IsolatedData[''] = tag('new-prefix'); },
    ([, floor]) => { floor.TavernDB_ACU_NativeSwipeState[''].entries[1].tag.storageFrame.version = 9; },
    ([, floor]) => {
      const activeTag = floor.TavernDB_ACU_NativeSwipeState[''].entries[0].tag;
      activeTag.storageFrame.checkpoint = { kind: 'full', reason: 'compaction' };
      floor.TavernDB_ACU_IsolatedData = { '': activeTag };
    },
  ]) {
    const copy = structuredClone(host);
    damage(copy.chat);
    assert.equal(inspect(db, copy).mode, 'swipe-unconfirmed');
  }
});

test('V2 正文相同时，缺归档基底、缺指纹或含错误楼层帧仍须只读', () => {
  const host = ordinaryHost();
  const db = { getTableHistoryContext: () => identity };
  const archive = { version: 2, activeBody: '甲', activeFingerprint: 'fnv1a:a47be0cc',
    base: { 0: null }, entries: [{ body: '甲', frames: {} }, { body: '乙', frames: { 0: null } }] };
  Object.assign(host.chat[0], { swipe_id: 0, swipes: ['甲', '乙'], mes: '甲', TavernDB_ACU_NativeSwipeState: { '': archive } });
  assert.doesNotThrow(() => writable(db, host));
  for (const damage of [
    value => { delete value.activeFingerprint; },
    value => { delete value.base[0]; },
    value => { value.entries[0].frames[3] = null; },
    value => { value.entries[1].frames[0] = { storageFrame: { version: 2 } }; },
  ]) {
    const copy = structuredClone(host);
    damage(copy.chat[0].TavernDB_ACU_NativeSwipeState['']);
    assert.equal(inspect(db, copy).mode, 'swipe-unconfirmed');
  }
});

test('旧库保留普通读写。新库的普通群聊和冷候选无需取得零层历史', () => {
  assert.doesNotThrow(() => writable({}));
  const host = ordinaryHost();
  host.chat[0].swipes = [null, '合成候选'];
  let calls = 0;
  assert.doesNotThrow(() => writable(api(() => { calls++; throw failure('history-unavailable'); }), host));
  assert.equal(calls, 0);
});

test('有载体时只认明确关闭；损坏、检查中、缺少宿主身份或不完整 API 都阻止写入', () => {
  const host = ordinaryHost();
  carrier(host);
  const disabled = api(() => { throw failure('mode-disabled'); });
  assert.doesNotThrow(() => writable(disabled, host));
  for (const code of ['not-ready', 'scope-changed', 'history-unavailable', 'storage-read-failed']) {
    assert.throws(() => writable(api(() => { throw failure(code); }), host), /暂时只读/);
  }
  for (const other of [null, { ...host, chatId: '别的聊天' }, { ...host, chat: [] }]) {
    assert.throws(() => writable(disabled, other), /暂时只读/);
  }
  assert.throws(() => writable({ ...disabled, zeroLayer: {} }, host), /暂时只读/);
  assert.throws(() => writable(api(() => () => {}), host), /暂时只读/);
  assert.throws(() => writable({ ...disabled, getTableHistoryContext() { throw failure('mode-disabled'); } }, host), /暂时只读/);
});

test('逻辑分支同步订阅、刷新与取消；临时写入探测会释放订阅', () => {
  const host = ordinaryHost();
  carrier(host);
  const listeners = new Set();
  const db = api(fn => {
    listeners.add(fn);
    fn({ kind: 'snapshot' });
    return () => listeners.delete(fn);
  });
  const changes = [];
  const watched = inspect(db, host, change => changes.push(change.kind));
  assert.equal(watched.mode, 'zero-layer');
  assert.deepEqual(changes, []);
  assert.throws(() => writable(db, host), /当前分支的表格只读/);
  assert.equal(listeners.size, 1);
  for (const fn of listeners) { fn({ kind: 'changed' }); fn({ kind: 'scope-invalidated' }); }
  assert.deepEqual(changes, ['changed', 'scope-invalidated']);
  watched.unsubscribe();
  assert.equal(listeners.size, 0);
});

test('普通聊天开始的一批修改，在同聊进入零层后拒绝后续单元格、新行、删行和刷新', async () => {
  const host = ordinaryHost();
  const calls = [];
  const db = {
    ...api(fn => { fn({ kind: 'snapshot' }); return () => {}; }),
    updateCell() { calls.push('update'); return true; },
    insertRow() { calls.push('insert'); return true; },
    deleteRow() { calls.push('delete'); return true; },
    refreshDataAndWorldbook() { calls.push('refresh'); return true; },
  };
  const bound = bindCrudWriteContext(db, () => db, () => 0, () => host.chat, () => writable(db, host));
  assert.equal(await bound.updateCell(), true);
  carrier(host);
  for (const action of ['updateCell', 'insertRow', 'deleteRow', 'refreshDataAndWorldbook']) {
    await assert.rejects(bound[action](), /当前分支的表格只读/);
  }
  assert.deepEqual(calls, ['update']);
});

test('撤销 A 分支后合并通知，等撤销结束再订阅和显示 B；卸载时清掉排队重绘', async () => {
  const host = ordinaryHost();
  carrier(host);
  let branch = 'A';
  let displayed = branch;
  let revoking = false;
  let listener;
  let renders = 0;
  const db = api(fn => {
    if (revoking) throw failure('scope-changed');
    listener = fn;
    fn({ kind: 'snapshot', branchId: branch });
    return () => { listener = null; };
  });
  const observer = createTableModeObserver(() => { displayed = null; }, () => {
    renders++;
    assert.equal(observer.observe(db, host), 'zero-layer');
    displayed = branch;
  });
  assert.equal(observer.observe(db, host), 'zero-layer');
  revoking = true;
  listener({ kind: 'changed' });
  listener({ kind: 'scope-invalidated' });
  assert.equal(displayed, null);
  assert.equal(renders, 0);
  branch = 'B';
  revoking = false;
  await Promise.resolve();
  assert.equal(displayed, 'B');
  assert.equal(renders, 1);
  listener({ kind: 'changed' });
  observer.dispose();
  await Promise.resolve();
  assert.equal(listener, null);
  assert.equal(renders, 1);
});
