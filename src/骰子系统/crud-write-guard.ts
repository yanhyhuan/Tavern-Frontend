/* Modified by yanhyhuan on 2026-11-06: Tavern Frontend V1.0.1 database-template, public-CRUD and extension compatibility. Upstream: jerryzmtz/my-tavern-scripts v6.32; see LICENSE. */
type TableData = Record<string, any>;
type ContextApi = {
  getTableHistoryContext?: () => unknown;
};

// 原生 Swipe 切换末楼回复时，宿主可能已经换了 swipe_id，而后续异步事件监听器尚未运行。
// 只记录操作开始时的那一楼，普通追加消息不应取消一个仍属于原候选的操作。
export const captureSwipeCandidate = (getChat?: () => unknown): (() => boolean) => {
  const chat = getChat?.();
  if (!Array.isArray(chat)) return () => true;
  const index = chat.length - 1;
  const message = chat[index];
  if (!message || message.is_user) return () => true;
  const swipeId = message.swipe_id ?? 0;
  return () => {
    const current = getChat?.();
    const floor = Array.isArray(current) ? current[index] : undefined;
    return Boolean(floor && !floor.is_user && (floor.swipe_id ?? 0) === swipeId);
  };
};

// 只使用数据库 1.3.6 的公开上下文 API；空 isolationKey 也是有效环境。
export const bindCrudWriteContext = <T extends ContextApi>(
  api: T,
  getCurrentApi: () => unknown,
  getEpoch: () => number,
  getChat?: () => unknown,
  assertWritable?: () => void,
): T & { assertCurrent: () => void } => {
  const fingerprint = (): string => {
    const context = api.getTableHistoryContext?.() as Record<string, unknown> | undefined;
    const chatId = context?.chatId;
    const hasChatId = (typeof chatId === 'string' && chatId.trim().length > 0) ||
      (typeof chatId === 'number' && Number.isFinite(chatId));
    if (context?.version !== 1 || !hasChatId ||
        typeof context.isolationKey !== 'string') {
      throw new Error('无法确认数据库聊天/隔离环境，请等待数据库就绪后再保存。');
    }
    return JSON.stringify([context.chatId, context.characterId, context.groupId, context.isolationKey]);
  };
  const origin = fingerprint();
  const epoch = getEpoch();
  const sameCandidate = captureSwipeCandidate(getChat);
  const assertCurrent = (): void => {
    if (getCurrentApi() !== api || fingerprint() !== origin) {
      throw new Error('聊天或数据库隔离环境已切换，已停止剩余写入；先前操作可能已部分保存，请回到原聊天核对。');
    }
    if (!sameCandidate() || getEpoch() !== epoch) {
      throw new Error('聊天或候选回复已切换，已停止剩余写入；请回到原候选核对已经提交的操作。');
    }
  };
  const bound = Object.create(api);
  bound.assertCurrent = assertCurrent;
  for (const name of ['updateCell', 'insertRow', 'deleteRow', 'exportTableSnapshotsAtMessages', 'refreshDataAndWorldbook']) {
    const method = (api as Record<string, any>)[name];
    if (typeof method !== 'function') continue;
    bound[name] = async (...args: unknown[]) => {
      assertCurrent();
      if (name !== 'exportTableSnapshotsAtMessages') assertWritable?.();
      // 原版 1.3.6 的公开 CRUD 没有 expectedChat/取消参数；前后检查只能
      // 阻止后续调用，不能原子取消已进入数据库内部的调用。
      const result = await method.apply(api, args);
      assertCurrent();
      if (name !== 'exportTableSnapshotsAtMessages') assertWritable?.();
      return result;
    };
  }
  for (const name of ['getCurrentData', 'exportTableAsJson', '_notifyTableUpdate']) {
    const method = (api as Record<string, any>)[name];
    if (typeof method !== 'function') continue;
    bound[name] = (...args: unknown[]) => {
      assertCurrent();
      if (name === '_notifyTableUpdate') assertWritable?.();
      return method.apply(api, args);
    };
  }
  return bound;
};

const cellEquals = (left: unknown, right: unknown): boolean => String(left ?? '') === String(right ?? '');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const sheetShape = (sheet: any): string =>
  JSON.stringify([sheet?.uid, sheet?.name, sheet?.content?.[0], sheet?.sourceData?.ddl]);

const rowsById = (sheet: any): Map<string, any[]> => {
  if (!Array.isArray(sheet?.content) || !Array.isArray(sheet.content[0])) {
    throw new Error('表格结构无效，已取消正则保存。');
  }
  const result = new Map<string, any[]>();
  for (const row of sheet.content.slice(1)) {
    const id = Array.isArray(row) ? String(row[0] ?? '').trim() : '';
    if (!id || result.has(id) || row.length !== sheet.content[0].length) {
      throw new Error(`表“${sheet.name}”存在缺失/重复 row_id 或行宽冲突，已取消保存。`);
    }
    result.set(id, row);
  }
  return result;
};

export type RegexCellChange = { sheetKey: string; rowId: string; colIndex: number; value: unknown };

const sheetKeysOf = (data: TableData): string[] => Object.keys(data || {}).filter(key => key.startsWith('sheet_')).sort();

/** SQLite 导出使用新 key，历史可保留旧 key。只为回放验证投影显式别名，不修改任一份数据。 */
export const alignRegexReplaySheets = (runtime: TableData, replay: TableData): TableData => {
  const runtimeKeys = sheetKeysOf(runtime);
  const replayKeys = sheetKeysOf(replay);
  if (replayKeys.length !== runtimeKeys.length) throw new Error('历史回放的表格集合与运行时不同。');
  if (runtimeKeys.every((key, index) => key === replayKeys[index])) return replay;
  const hasAlias = (sheet: any, key: string): boolean =>
    Array.isArray(sheet?.sourceData?.tableAliases) && sheet.sourceData.tableAliases.includes(key);
  const used = new Set<string>();
  const aligned: TableData = {};
  for (const key of runtimeKeys) {
    const original = runtime[key];
    const matches = replayKeys.filter(oldKey => key === oldKey || hasAlias(original, oldKey) || hasAlias(replay[oldKey], key));
    if (matches.length !== 1 || used.has(matches[0])) {
      throw new Error(`表“${original?.name || key}”缺少唯一的历史编号或别名，不能确认正则保存成功。`);
    }
    const [oldKey] = matches;
    used.add(oldKey);
    const historical = replay[oldKey];
    if (key === oldKey) { aligned[key] = historical; continue; }
    const name = original?.name;
    if (original?.uid !== key || historical?.uid !== oldKey || typeof name !== 'string' || !name.trim() ||
        historical.name !== name || runtimeKeys.some(other => other !== key && runtime[other]?.name === name) ||
        replayKeys.some(other => other !== oldKey && replay[other]?.name === name)) {
      throw new Error(`表“${name || key}”的历史身份不一致或重名，不能确认正则保存成功。`);
    }
    // 只替换已证实互为别名的标识。表头、DDL、所有行和列仍交给同一套完整性检查。
    aligned[key] = { ...historical, uid: key };
  }
  return aligned;
};

// 原版 CRUD 在内部等待后才选择行；除目标值外，还必须核对未修改的数据。
// 这只能发现并发副作用，不能原子取消或回滚已进入原版 API 的调用。
export const assertRegexScopeUnchanged = (
  before: TableData,
  actual: TableData,
  changes: RegexCellChange[],
): void => {
  const sheetKeys = sheetKeysOf(before);
  if (JSON.stringify(sheetKeys) !== JSON.stringify(sheetKeysOf(actual))) {
    throw new Error('正则保存期间表格集合已变化，不能确认保存成功。');
  }
  for (const key of sheetKeys) {
    const original = before[key];
    const live = actual[key];
    if (sheetShape(original) !== sheetShape(live)) {
      throw new Error(`表“${original?.name || key}”身份或结构已变化，不能确认正则保存成功。`);
    }
    const targets = changes.filter(change => change.sheetKey === key);
    if (targets.length === 0) {
      if (JSON.stringify(original?.content) !== JSON.stringify(live?.content)) {
        throw new Error(`未修改的表“${original?.name || key}”数据发生变化，不能确认正则保存成功。`);
      }
      continue;
    }
    const oldRows = rowsById(original);
    const liveRows = rowsById(live);
    if (oldRows.size !== liveRows.size || [...oldRows.keys()].some(id => !liveRows.has(id))) {
      throw new Error(`表“${original.name}”行身份已变化，不能确认正则保存成功。`);
    }
    const targetCells = new Set(targets.map(change => JSON.stringify([change.rowId, change.colIndex])));
    for (const [id, row] of oldRows) {
      const liveRow = liveRows.get(id)!;
      for (let colIndex = 1; colIndex < row.length; colIndex++) {
        if (!targetCells.has(JSON.stringify([id, colIndex])) && !cellEquals(row[colIndex], liveRow[colIndex])) {
          throw new Error(`表“${original.name}”未修改的单元格 row_id=${id}、列“${original.content[0][colIndex]}”发生变化，不能确认正则保存成功。`);
        }
      }
    }
  }
};

// 以转换前快照计算真正的变更，再合并到最新公开快照，避免覆盖排队期间的其他编辑。
export const prepareRegexCellChanges = (
  before: TableData,
  desired: TableData,
  current: TableData,
  keys: string[],
): { data: TableData; sheetKeys: string[]; changes: RegexCellChange[] } => {
  const data = clone(current);
  const changes: RegexCellChange[] = [];
  const sheetKeys: string[] = [];
  for (const key of new Set(keys)) {
    const original = before[key];
    const next = desired[key];
    const live = data[key];
    if (!key.startsWith('sheet_') || !original || !next || !live ||
        sheetShape(original) !== sheetShape(next) || sheetShape(original) !== sheetShape(live)) {
      throw new Error(`表“${original?.name || key}”身份或结构已变化，已取消正则保存。`);
    }
    const oldRows = rowsById(original);
    const nextRows = rowsById(next);
    const liveRows = rowsById(live);
    if (oldRows.size !== nextRows.size || [...oldRows.keys()].some(id => !nextRows.has(id))) {
      throw new Error('正则转换不能新增/删除行或更换 row_id。');
    }
    for (const [id, row] of oldRows) {
      const nextRow = nextRows.get(id)!;
      for (let colIndex = 1; colIndex < row.length; colIndex++) {
        if (cellEquals(row[colIndex], nextRow[colIndex])) continue;
        const liveRow = liveRows.get(id);
        if (!liveRow || (!cellEquals(liveRow[colIndex], row[colIndex]) &&
            !cellEquals(liveRow[colIndex], nextRow[colIndex]))) {
          throw new Error(`表“${original.name}” row_id=${id} 的“${original.content[0][colIndex]}”已被其他操作修改，已取消保存。`);
        }
        changes.push({ sheetKey: key, rowId: id, colIndex, value: nextRow[colIndex] });
        liveRow[colIndex] = nextRow[colIndex];
      }
    }
    if (changes.some(change => change.sheetKey === key)) sheetKeys.push(key);
  }
  return { data, sheetKeys, changes };
};

export const countVerifiedRegexChanges = (data: TableData, changes: RegexCellChange[]): number =>
  changes.filter(change => {
    const row = rowsById(data[change.sheetKey]).get(change.rowId);
    return row && cellEquals(row[change.colIndex], change.value);
  }).length;
