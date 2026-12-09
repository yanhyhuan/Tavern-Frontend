type DatabaseMode = 'ordinary' | 'zero-layer' | 'unconfirmed' | 'swipe-unconfirmed';
type ModeChange = { kind?: string };
type Database = {
  getTableHistoryContext?: () => { chatId?: unknown; characterId?: unknown; groupId?: unknown; isolationKey?: unknown } | null;
  zeroLayer?: { subscribe?: (fn: (change: ModeChange) => void) => () => void };
};
type Host = { chat?: unknown; chatId?: unknown; characterId?: unknown; groupId?: unknown };

export const databaseReadOnlyMessage = (mode: DatabaseMode): string =>
  mode === 'zero-layer' ? '零层聊天：当前分支的表格只读。' :
  mode === 'swipe-unconfirmed' ? '数据库尚未确认表格属于当前候选回复，暂时只读。可切回原候选，或等数据库完成切表后重新检查。' :
  mode === 'unconfirmed' ? '数据库尚未确认当前表格模式，暂时只读。' : '';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 上游 getTableDataFingerprint_ACU 对正文和 V1 归档之前各楼的表帧使用同一指纹格式。
function swipeFingerprint(value: unknown): string {
  let hash = 2166136261;
  const json = JSON.stringify(value, (_key, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 16777619);
  return 'fnv1a:' + (hash >>> 0).toString(16).padStart(8, '0');
}

function isolatedTag(message: unknown, key: string): unknown {
  const raw = isRecord(message) ? message.TavernDB_ACU_IsolatedData : null;
  const tags = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return isRecord(tags) && isRecord(tags[key]) ? tags[key] : null;
}

type TableTag = Record<string, unknown> & { storageFrame: Record<string, unknown> };
function isTableTag(tag: unknown): tag is TableTag {
  return isRecord(tag) && isRecord(tag.storageFrame) &&
    tag.storageFrame.version === 2 && Array.isArray(tag.storageFrame.logEntries);
}

// V1 只能在宿主可以重建回滚基底时升级，等同上游 rollTailTag_ACU 不返回 undefined。
function canRollLegacyTag(tag: TableTag): boolean {
  const frame = tag.storageFrame;
  const cp = isRecord(frame.checkpoint) ? frame.checkpoint : {};
  if (tag.compatTransitionCheckpoint || tag.spv79TransitionCheckpoint || frame.manualRefillProgress ||
      cp.manualRefillProgress || (Array.isArray(frame.sheetTimelineEvents) && frame.sheetTimelineEvents.length) ||
      (cp.kind === 'full' && cp.reason === 'compaction')) return false;
  const event = isRecord(cp.event) ? cp.event : {};
  const initialFill = cp.kind === 'full' && cp.reason === 'init' &&
    [event.filledSheetKeys, event.groupKeys].some(keys => Array.isArray(keys) && keys.length);
  return !initialFill || !isRecord(frame.perSheetCheckpoints) || !Object.keys(frame.perSheetCheckpoints).length;
}

function validFrames(value: unknown, lastIndex: number): value is Record<string, unknown> {
  return isRecord(value) && Object.entries(value).every(([key, tag]) =>
    /^(0|[1-9]\d*)$/.test(key) && Number(key) <= lastIndex && (tag === null || isTableTag(tag)));
}

function optionalHiddenRows(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(id => typeof id === 'string'));
}

function archiveMatches(binding: Record<string, unknown>, body: string, chat: unknown[], key: string): boolean {
  const entries = binding.entries;
  if (binding.activeBody !== body || !Array.isArray(entries) ||
      !entries.every(entry => isRecord(entry) && typeof entry.body === 'string') ||
      new Set(entries.map(entry => entry.body)).size !== entries.length) return false;
  const active = entries.find(entry => entry.body === body);
  if (!active) return false;
  const lastIndex = chat.length - 1;
  if (binding.version === 1) {
    return entries.every(entry => isTableTag(entry.tag)) && canRollLegacyTag(active.tag) &&
      JSON.stringify(active.tag) === JSON.stringify(isolatedTag(chat[lastIndex], key)) &&
      binding.prefixFingerprint === swipeFingerprint(chat.slice(0, lastIndex).map(msg => isolatedTag(msg, key)));
  }
  const base = binding.base;
  return binding.version === 2 && typeof binding.activeFingerprint === 'string' && !!binding.activeFingerprint &&
    validFrames(base, lastIndex) && Object.hasOwn(base, lastIndex) && optionalHiddenRows(binding.baseHiddenRowIds) &&
    entries.every(entry => validFrames(entry.frames, lastIndex) && optionalHiddenRows(entry.hiddenRowIds) &&
      Object.keys(entry.frames).every(index => Object.hasOwn(base, index)));
}

/** 1.4.3 / 2.1.3 的普通表可以由候选共享。仅当本楼、本隔离槽已有绑定时核对归属。
 * 切换失败时数据库保留旧 activeBody；全局更新通知、宿主停止动画或重新打开聊天都不能代替它。 */
function ordinaryTableMode(api: Database, host?: Host | null): DatabaseMode {
  const chat = Array.isArray(host?.chat) ? host.chat : [];
  const tail = chat.at(-1);
  if (!tail || tail.is_user || tail.is_system || tail.TavernDB_ACU_NativeSwipeState === undefined) return 'ordinary';
  const container: unknown = tail.TavernDB_ACU_NativeSwipeState;
  const history = api.getTableHistoryContext?.();
  if (!isRecord(container) || !history || typeof history.isolationKey !== 'string' ||
      host?.chatId == null || host.chatId !== history.chatId ||
      (host.characterId ?? null) !== (history.characterId ?? null) ||
      (host.groupId ?? null) !== (history.groupId ?? null)) return 'swipe-unconfirmed';
  const key = history.isolationKey;
  if (!Object.prototype.hasOwnProperty.call(container, key)) return 'ordinary';
  const binding = container[key];
  const { swipes, swipe_id: slot } = tail;
  const body = tail.mes ?? tail.message;
  if (!isRecord(binding) || tail.tt_swipe_cold || !Array.isArray(swipes) ||
      !swipes.every(text => typeof text === 'string' && text.trim()) ||
      !Number.isInteger(slot) || typeof body !== 'string' || !body.trim() ||
      swipes[slot] !== body || swipes.indexOf(body) !== swipes.lastIndexOf(body)) return 'swipe-unconfirmed';
  if (Array.isArray(binding.entries)) {
    return archiveMatches(binding, body, chat, key) ? 'ordinary' : 'swipe-unconfirmed';
  }
  if (binding.version === 2 && binding.entries === undefined && binding.slot === slot &&
      typeof binding.head === 'string' && binding.bodyFingerprint === swipeFingerprint(body)) {
    // 旧库的普通手工改表可推进 head 而未刷新单候选绑定；只有一个候选时正文与槽已足够区分归属。
    if (swipes.length === 1) return 'ordinary';
    const tag = isolatedTag(tail, key);
    if (isTableTag(tag) && tag.storageFrame.headRevision === binding.head) return 'ordinary';
  }
  return 'swipe-unconfirmed';
}

/** 与上游 1.4.3 hasZeroLayerCarrierField_ACU 相同，仅检查字段是否存在。 */
function readCarrierPresence(api: Database, host?: Host | null): 'absent' | 'present' | 'unknown' {
  const history = api.getTableHistoryContext?.();
  if (!history || !host || host.chatId == null || host.chatId === '' || host.chatId !== history.chatId ||
      (host.characterId ?? null) !== (history.characterId ?? null) || (host.groupId ?? null) !== (history.groupId ?? null) ||
      !Array.isArray(host.chat) || !host.chat.length ||
      !host.chat.every(message => message && typeof message === 'object' && !Array.isArray(message))) return 'unknown';
  return host.chat.some(message => Object.prototype.hasOwnProperty.call(message, '_acu_zero_layer_v1')) ? 'present' : 'absent';
}

/** subscribe 在同一调用栈绑定活动分支，并立即推送 snapshot。普通模式没有可订阅的分支。 */
export function inspectDatabaseTableAccess(
  rawApi: unknown, host: Host | null | undefined, onChange?: (change: ModeChange) => void,
): { mode: DatabaseMode; unsubscribe?: () => void } {
  if (!rawApi || typeof rawApi !== 'object') return { mode: 'unconfirmed' };
  const api = rawApi as Database;
  try {
    if (!('zeroLayer' in api)) return { mode: ordinaryTableMode(api, host) };
    if (!api.zeroLayer || typeof api.zeroLayer.subscribe !== 'function') return { mode: 'unconfirmed' };
    // 普通群聊与 TT 冷候选可能缺少零层所需的角色/正文条件。数据库也先检查载体，再走普通表。
    const carrier = readCarrierPresence(api, host);
    if (carrier === 'unknown') return { mode: 'unconfirmed' };
    if (carrier === 'absent') return { mode: ordinaryTableMode(api, host) };
    let gotSnapshot = false;
    let unsubscribe: () => void;
    try {
      unsubscribe = api.zeroLayer.subscribe(change => {
        if (change?.kind === 'snapshot') gotSnapshot = true;
        else onChange?.(change);
      });
    } catch (error) {
      // 仍有旧载体的聊天，退出零层后以数据库自身明确返回的 mode-disabled 为准。
      return { mode: (error as { code?: string } | null)?.code === 'mode-disabled' ? ordinaryTableMode(api, host) : 'unconfirmed' };
    }
    if (typeof unsubscribe !== 'function') return { mode: 'unconfirmed' };
    if (!gotSnapshot || !onChange) unsubscribe();
    if (!gotSnapshot) return { mode: 'unconfirmed' };
    return { mode: 'zero-layer', unsubscribe: onChange ? unsubscribe : undefined };
  } catch {
    return { mode: 'unconfirmed' };
  }
}

export function requireWritableDatabaseTable(api: unknown, host?: Host | null): void {
  const message = databaseReadOnlyMessage(inspectDatabaseTableAccess(api, host).mode);
  if (message) throw new Error(message);
}

/** 数据库会在撤销旧分支的同一调用栈内发通知。等它完成撤销后再重新订阅。 */
export function createTableModeObserver(clearCachedTable: () => void, redraw: () => void) {
  let release: (() => void) | undefined;
  let refreshGeneration = 0;
  let scheduled = false;
  const onChange = () => {
    clearCachedTable();
    if (scheduled) return;
    scheduled = true;
    const generation = refreshGeneration;
    queueMicrotask(() => {
      if (generation !== refreshGeneration) return;
      scheduled = false;
      redraw();
    });
  };
  return {
    observe(api: unknown, host: Host | null | undefined): DatabaseMode {
      release?.();
      const access = inspectDatabaseTableAccess(api, host, onChange);
      release = access.unsubscribe;
      return access.mode;
    },
    dispose() {
      refreshGeneration++;
      scheduled = false;
      release?.();
      release = undefined;
    },
  };
}
