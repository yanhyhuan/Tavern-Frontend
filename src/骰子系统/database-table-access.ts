type DatabaseMode = 'ordinary' | 'zero-layer' | 'unconfirmed';
type ModeChange = { kind?: string };
type Database = {
  getTableHistoryContext?: () => { chatId?: unknown; characterId?: unknown; groupId?: unknown } | null;
  zeroLayer?: { subscribe?: (fn: (change: ModeChange) => void) => () => void };
};
type Host = { chat?: unknown; chatId?: unknown; characterId?: unknown; groupId?: unknown };

export const databaseReadOnlyMessage = (mode: DatabaseMode): string =>
  mode === 'zero-layer' ? '零层聊天：当前分支的表格只读。' :
  mode === 'unconfirmed' ? '数据库尚未确认当前表格模式，暂时只读。' : '';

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
    if (!('zeroLayer' in api)) return { mode: 'ordinary' };
    if (!api.zeroLayer || typeof api.zeroLayer.subscribe !== 'function') return { mode: 'unconfirmed' };
    // 普通群聊与 TT 冷候选可能缺少零层所需的角色/正文条件。数据库也先检查载体，再走普通表。
    const carrier = readCarrierPresence(api, host);
    if (carrier === 'unknown') return { mode: 'unconfirmed' };
    if (carrier === 'absent') return { mode: 'ordinary' };
    let gotSnapshot = false;
    let unsubscribe: () => void;
    try {
      unsubscribe = api.zeroLayer.subscribe(change => {
        if (change?.kind === 'snapshot') gotSnapshot = true;
        else onChange?.(change);
      });
    } catch (error) {
      // 仍有旧载体的聊天，退出零层后以数据库自身明确返回的 mode-disabled 为准。
      return { mode: (error as { code?: string } | null)?.code === 'mode-disabled' ? 'ordinary' : 'unconfirmed' };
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
