type Scope = { sessionId: string; branchId: string };
type Change = Scope & { kind: 'snapshot' | 'changed' | 'scope-invalidated'; headTurnId: string | null };
type Input = { sessionId: string; activeBranchId: string; raw: string };
type Turn = { turnId: string; parentTurnId: string | null; input: string;
  userRef: Scope & { kind: string; role: string; turnId: string } };
type History = {
  subscribe: (listener: (change: Change) => void) => () => void;
  readHistory: (query: { version: 1; turnId: string }) => Promise<
    { ok: true; value: { items: Turn[] } } | { ok: false; error: { code?: string; message: string } }>;
};
type Database = {
  zeroLayer: History;
  registerZeroLayerInputTransform: (transform: (input: Input) => string) => () => void;
};

export function usesZeroLayerSend(bridgeInstalled: boolean, readMode: () => string): boolean {
  return bridgeInstalled && readMode() === 'zero-layer';
}

export function prepareZeroLayerDiceInput(raw: string, hasResult: (text: string) => boolean,
  rollIfEnabled: () => string | null): string {
  if (raw.includes('[投骰结果已隐藏]')) throw new Error('当前输入仍含隐藏骰点占位符，请重新插入骰点后发送。');
  if (!raw.trim() || hasResult(raw)) return raw;
  const roll = rollIfEnabled();
  if (!roll) return raw;
  const end = '</本轮用户输入>';
  return raw.includes(end) ? raw.replace(end, () => ' ' + roll + end) : raw.trimEnd() + ' ' + roll;
}

/** 只认订阅之后新发布的子回合。初始快照、恢复旧 head 和已撤销分支不发奖励。 */
export function installZeroLayerTurns(api: Database, prepareInput: (raw: string) => string,
  onPublished: (receipt: string, input: string) => boolean, onError: (error: unknown) => void,
  onScopeChanged: () => void = () => {}) {
  let release: (() => void) | undefined;
  let scope: Scope | undefined;
  let generation = 0;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    generation++;
    clearTimeout(retry);
    retry = undefined;
    if (scope) onScopeChanged();
    scope = undefined;
    release?.();
    release = undefined;
  };
  const observe = () => {
    if (disposed || release) return;
    const version = ++generation;
    let previousHead: string | null = null;
    const pending: Array<{ head: string; parent: string | null }> = [];
    let busy = false;
    let failures = 0;
    const drain = async () => {
      if (busy || !pending.length || retry || version !== generation) return;
      busy = true;
      try {
        while (version === generation && scope && pending.length) {
          const entry = pending[0];
          const result = await api.zeroLayer.readHistory({ version: 1, turnId: entry.head });
          if (version !== generation) return;
          if (pending[0] !== entry) continue;
          if (!result.ok) throw new Error(result.error.message);
          const turn = result.value.items[0];
          if (!turn || turn.turnId !== entry.head) throw new Error('未能取得指定逻辑回合。');
          const ref = turn?.userRef;
          if (turn.parentTurnId === entry.parent && typeof turn.input === 'string' &&
              ref?.kind === 'logical' && ref.role === 'user' && ref.turnId === entry.head &&
              ref.sessionId === scope.sessionId && ref.branchId === scope.branchId) {
            if (!onPublished(JSON.stringify([ref.sessionId, ref.branchId, entry.head]), turn.input))
              throw new Error('本次骰运尚未保存。');
          }
          pending.shift();
          failures = 0;
        }
      } catch (error) {
        if (version !== generation) return;
        failures++;
        if (failures <= 2) {
          retry = setTimeout(() => { retry = undefined; void drain(); }, 150 * failures);
        } else onError(error); // 保留队首，下次收到同一分支通知再试。
      } finally { busy = false; }
    };
    const unsubscribe = api.zeroLayer.subscribe(change => {
      if (version !== generation) return;
      if (change.kind === 'scope-invalidated') { reset(); return; }
      if (change.kind === 'snapshot') {
        onScopeChanged();
        scope = { sessionId: change.sessionId, branchId: change.branchId };
        previousHead = change.headTurnId;
        return;
      }
      if (!scope || change.sessionId !== scope.sessionId || change.branchId !== scope.branchId) return;
      const parent = previousHead;
      const head = change.headTurnId;
      previousHead = head;
      if (parent !== head) {
        const rewound = pending.findIndex(entry => entry.parent === head);
        if (rewound >= 0) pending.splice(rewound);
        else if (head) pending.push({ head, parent });
      }
      if (failures > 2) failures = 0;
      void drain();
    });
    if (version === generation && scope) release = unsubscribe;
    else unsubscribe();
  };
  const unregister = api.registerZeroLayerInputTransform(input => {
    observe();
    if (!scope || scope.sessionId !== input.sessionId || scope.branchId !== input.activeBranchId)
      throw new Error('零层分支已变化，请在当前分支重新发送。');
    return prepareInput(input.raw);
  });
  return { observe, reset, dispose() { disposed = true; reset(); unregister(); } };
}
