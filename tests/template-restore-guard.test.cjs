const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const Module = require('node:module');
const ts = require('typescript');

// Run the production restore, error handling and rollback with a controllable database.
const sourceFile = path.join(__dirname, '../src/骰子系统/index.ts');
const comparisonsFile = path.join(path.dirname(sourceFile), 'table-template-requirements.ts');
const comparisons = new Module(comparisonsFile, module);
comparisons.paths = module.paths;
comparisons._compile(ts.transpileModule(fs.readFileSync(comparisonsFile, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, comparisonsFile);
const ast = ts.createSourceFile(sourceFile, fs.readFileSync(sourceFile, 'utf8'), ts.ScriptTarget.Latest, true);
const needed = new Set([
  'isDiceConfigBackupRecord', 'cloneDiceConfigBackupValue', 'hasDiceConfigBackupTableTemplateResource',
  'readDiceConfigBackupChatTemplate', 'assertDiceConfigBackupTemplateWritable', 'importDiceConfigBackupChatTemplate',
  'restoreDiceConfigBackupTableTemplate', 'restoreDiceConfigBackupTableTemplateRollbackSnapshot',
  'restoreDiceConfigBackupModuleResources', 'applyDiceConfigBackup',
]);
const production = [];
function collect(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && needed.delete(node.name.text)) {
    production.push(`const ${node.name.text} = ${node.initializer.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
}
collect(ast);
assert.equal(needed.size, 0, 'missing production declarations: ' + [...needed]);
const script = new vm.Script(ts.transpileModule(production.join('\n') + '\napplyDiceConfigBackup;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);

function fixture(options = {}) {
  const state = { template: { name: 'old' }, chat: 'A', busy: false, zeroLayer: false, calls: [], catalogWrites: 0 };
  const api = {
    getTableTemplate: () => state.template,
    async importTemplateFromData(template, { scope }) {
      assert.equal(scope, 'chat');
      assert.equal(this, api);
      state.calls.push(template.name);
      if (options.importResult) return options.importResult(template, state);
      state.template = template;
      return { success: true, scope: 'chat' };
    },
  };
  if (!options.legacy) api.isTableFillInProgress = () => options.busy ? options.busy(state) : state.busy;
  const run = script.runInNewContext({
    console, Error, ...comparisons.exports,
    DICE_CONFIG_BACKUP_FORMAT: 'backup', DICE_CONFIG_BACKUP_SCHEMA_VERSION: 1,
    DICE_CONFIG_BACKUP_TABLE_TEMPLATE_RESOURCE_KEY: 'tableTemplate',
    DICE_CONFIG_BACKUP_GACHA_CATALOG_RESOURCE_KEY: 'catalog',
    STORAGE_KEY_GACHA_ITEM_SETTINGS: 'items', STORAGE_KEY_GACHA_POOL_SETTINGS: 'pools',
    normalizeDiceConfigBackupSelectedModuleIds: ids => ids,
    captureChatAttributeBinding: () => ({ assertCurrent() { if (state.chat !== 'A') throw Error('聊天已切换'); } }),
    getDiceConfigBackupTableTemplateApi: () => api,
    assertDatabaseTableWritable() { if (state.zeroLayer) throw Error('零层只读'); },
    getDiceConfigBackupModuleDefinition: name => ({ name, storageKeys: [] }),
    normalizeDiceConfigBackupGachaItemSettings: () => null,
    getRuntimeGachaRawData: () => ({}), getTableData: () => ({}), cachedRawData: null,
    syncDiceConfigBackupRuntimeAfterRestore() {},
    localStorage: { getItem: () => null, removeItem() {} },
    collectDiceConfigBackupGachaCatalogRollbackSnapshot: async () => ({ records: [] }),
    restoreDiceConfigBackupGachaCatalogSnapshot: async () => [],
    restoreDiceConfigBackupGachaCatalogRecords: async () => {
      state.catalogWrites++;
      options.catalog?.(state);
    },
    remapDiceConfigBackupGachaItemSettings() {},
  });
  const modules = { tableTemplate: { storage: {}, resources: { tableTemplate: options.template || { name: 'new' } } } };
  if (options.catalog) modules.gachaSettings = { storage: {}, resources: { catalog: [] } };
  return { state, restore: () => run({ format: 'backup', schemaVersion: 1, modules }, Object.keys(modules)) };
}

test('忙碌、忙闲查询异常、非布尔回报及零层都阻止导入', async () => {
  for (const busy of [() => true, () => { throw Error('忙闲查询失败'); }, () => undefined]) {
    const { state, restore } = fixture({ busy });
    await assert.rejects(restore());
    assert.deepEqual(state.calls, []);
  }
  const { state, restore } = fixture();
  state.zeroLayer = true;
  await assert.rejects(restore(), /零层/);
  assert.deepEqual(state.calls, []);
});

test('开始恢复后刚入队的填表仍阻止实际写入', async () => {
  let checks = 0;
  const { state, restore } = fixture({ busy: () => ++checks > 1 });
  await assert.rejects(restore(), /填表/);
  assert.deepEqual(state.calls, []);
});

test('旧数据库没有忙闲接口，仍只导入一次当前聊天模板', async () => {
  const { state, restore } = fixture({ legacy: true });
  assert.equal((await restore()).added, 1);
  assert.deepEqual(state.calls, ['new']);
});

test('数据库拒绝或返回不明结果时不会再次导入旧模板', async () => {
  for (const [importResult, message] of [
    [() => ({ scope: 'chat', success: false, message: '模板冲突' }), /模板冲突/],
    [() => undefined, /未确认/],
    [() => ({ scope: 'global', success: true }), /未确认/],
    [(template, state) => { state.template = template; throw Error('回执中断'); }, /提交结果不明/],
  ]) {
    const { state, restore } = fixture({ importResult });
    await assert.rejects(restore(), message);
    assert.deepEqual(state.calls, ['new']);
  }
});

test('后续模块失败时回滚已确认提交的模板；遇到新写入、切聊、零层或填表时保留现场', async () => {
  for (const [change, expected, reason] of [
    [() => {}, ['new', 'old'], /商城失败/],
    [s => { s.busy = true; }, ['new'], /填表/],
    [s => { s.zeroLayer = true; }, ['new'], /零层/],
    [s => { s.chat = 'B'; }, ['new'], /聊天已切换/],
    [s => { s.template = { name: 'edited' }; }, ['new'], /模板已变化/],
  ]) {
    const { state, restore } = fixture({ catalog(s) { change(s); throw Error('商城失败'); } });
    await assert.rejects(restore(), reason);
    assert.deepEqual(state.calls, expected);
  }
});

test('数据库导入在切聊后才返回成功，不向新聊天补写模板', async () => {
  let finishImport;
  const { state, restore } = fixture({
    importResult() { return new Promise(resolve => { finishImport = resolve; }); },
  });
  const restoring = restore();
  assert.equal(typeof finishImport, 'function');
  state.chat = 'B';
  finishImport({ scope: 'chat', success: true });
  await assert.rejects(restoring, /聊天已切换/);
  assert.deepEqual(state.calls, ['new']);
});

test('回滚请求的回执丢失时提示核对，不自动重发', async () => {
  const { state, restore } = fixture({
    importResult(template, s) {
      s.template = template;
      if (template.name === 'old') throw Error('回执中断');
      return { scope: 'chat', success: true };
    },
    catalog() { throw Error('商城失败'); },
  });
  await assert.rejects(restore(), /回滚.*提交结果不明/);
  assert.deepEqual(state.calls, ['new', 'old']);
});

test('正向提交后才收到回执，此时的外部模板不会当作本次结果并被回滚', async () => {
  let finish;
  const f = fixture({
    importResult(template, state) {
      state.template = template;
      return new Promise(resolve => { finish = resolve; });
    },
    catalog() { throw Error('商城失败'); },
  });
  const restoring = f.restore();
  while (!finish) await Promise.resolve();
  f.state.template = { name: '其他编辑器的模板' };
  finish({ success: true, scope: 'chat' });
  await assert.rejects(restoring, /模板回读与本次请求不一致/);
  assert.equal(f.state.catalogWrites, 0);
  assert.deepEqual(f.state.calls, ['new']);
  assert.equal(f.state.template.name, '其他编辑器的模板');
});

test('回滚提交后被外部编辑替代，不能确认旧模板已恢复', async () => {
  let finish;
  const f = fixture({
    importResult(template, state) {
      state.template = template;
      if (template.name === 'old') return new Promise(resolve => { finish = resolve; });
      return { success: true, scope: 'chat' };
    },
    catalog() { throw Error('商城失败'); },
  });
  const restoring = f.restore();
  while (!finish) await Promise.resolve();
  f.state.template = { name: '回滚期间的外部编辑' };
  finish({ success: true, scope: 'chat' });
  await assert.rejects(restoring, /未能确认旧模板回滚.*模板回读与本次请求不一致/);
  assert.deepEqual(f.state.calls, ['new', 'old']);
  assert.equal(f.state.template.name, '回滚期间的外部编辑');
});

test('接受旧配置标记与稳定表编号的确定性规范化，仍逐值核对元数据、别名和行内容', () => {
  const requested = { mate: { type: 'chatSheets', version: 1 }, sheet_import: {
    name: '示例表', uid: 'sheet_import', sourceData: { note: '原始说明' },
    updateConfig: { updateFrequency: 0 }, content: [['row_id', '名称'], [1, '原始内容']],
  } };
  const actual = structuredClone(requested);
  actual.mate.updateConfigUiSentinel = -1;
  actual.sheet_shi_li_biao = actual.sheet_import;
  delete actual.sheet_import;
  actual.sheet_shi_li_biao.uid = 'sheet_shi_li_biao';
  actual.sheet_shi_li_biao.sourceData.tableAliases = ['sheet_import'];
  actual.sheet_shi_li_biao.updateConfig = { updateFrequency: -1, uiSentinel: -1 };
  const { matchesImportedTemplate } = comparisons.exports;
  assert.equal(matchesImportedTemplate(requested, actual, {}), true);
  for (const edit of [
    t => { t.mate.version++; }, t => { t.sheet_shi_li_biao.sourceData.note = '其他说明'; },
    t => { t.sheet_shi_li_biao.sourceData.tableAliases.push('foreign'); },
    t => { t.sheet_shi_li_biao.content[1][1] = '他人内容'; },
  ]) {
    const edited = structuredClone(actual);
    edit(edited);
    assert.equal(matchesImportedTemplate(requested, edited, {}), false);
  }
});

test('已有表只允许 CREATE TABLE 声明重绑到真实表编号，SQL 正文和行数据仍须相同', () => {
  const { matchesImportedTemplate } = comparisons.exports;
  const ddl = "CREATE TABLE important_non_romance ( -- 重要角色表\n row_id INTEGER PRIMARY KEY,\n name TEXT DEFAULT 'important_non_romance' CHECK(length(name)>1) -- 姓名\n);";
  const key = 'sheet_zhong_yao_jue_se_biao';
  const before = { mate: { type: 'chatSheets' }, [key]: {
    uid: key, name: '重要角色表', sourceData: { ddl, note: '旧说明' }, content: [['row_id', '姓名'], [17, '样本']],
  } };
  const requested = structuredClone(before);
  requested[key].sourceData.note = '新说明';
  const actual = structuredClone(requested);
  const rebound = ddl.replace('CREATE TABLE important_non_romance', 'CREATE TABLE ' + key);
  actual[key].sourceData.ddl = rebound;
  assert.equal(matchesImportedTemplate(requested, actual, before), true);
  assert.equal(matchesImportedTemplate(requested, actual, {}), false);
  for (const [from, to] of [
    [key, 'unrelated_table'], ["'important_non_romance'", "'someone_else'"],
    ['length(name)>1', 'length(name)>2'], ['-- 姓名', '-- 代号'], ['name TEXT', 'name  TEXT'],
  ]) {
    actual[key].sourceData.ddl = rebound.replace(from, to);
    assert.equal(matchesImportedTemplate(requested, actual, before), false);
  }
  actual[key].sourceData.ddl = rebound;
  actual[key].content[1] = [1, ''];
  assert.equal(matchesImportedTemplate(requested, actual, before), false);
});

test('已提交但运行时未就绪时保留回执，不用旧表继续恢复商城', async () => {
  const importResult = (template, state) => {
    state.template = template;
    return { scope: 'chat', success: true, runtimeReady: false, postCommitWarning: '重载失败' };
  };
  const single = fixture({ importResult });
  const result = await single.restore();
  assert.equal(result.added, 1);
  assert.match(result.warnings[0], /已提交.*重载失败/);
  const multiple = fixture({ importResult, catalog() {} });
  await assert.rejects(multiple.restore(), /已提交/);
  assert.deepEqual(multiple.state.calls, ['new']);
  assert.equal(multiple.state.catalogWrites, 0);
});
