import { contextBridge, ipcRenderer } from 'electron';

// Narrow, explicit bridge. The renderer never receives Node APIs or raw ipcRenderer.
const invoke = (channel: string, arg?: unknown) => ipcRenderer.invoke(channel, arg);
const on = (channel: string) => (cb: (payload: unknown) => void) => {
  const listener = (_e: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('qa', {
  appInfo: () => invoke('app:info'),
  getSettings: () => invoke('settings:get'),
  saveSettings: (patch: unknown) => invoke('settings:save', patch),
  setSecret: (name: string, value: string, sessionOnly: boolean) => invoke('secrets:set', { name, value, sessionOnly }),
  clearSecret: (name: string) => invoke('secrets:clear', name),
  testClaude: () => invoke('claude:test'),
  testFigma: (fileUrl: string) => invoke('figma:test', fileUrl),
  installBrowser: () => invoke('browser:install'),
  getRun: () => invoke('run:get'),
  validateRun: (inputs: unknown) => invoke('run:validate', inputs),
  startRun: (inputs: unknown) => invoke('run:start', inputs),
  cancelRun: () => invoke('run:cancel'),
  continueLogin: () => invoke('run:continueLogin'),
  clearRun: () => invoke('run:clear'),
  saveFinding: (a: unknown) => invoke('finding:save', a),
  setFrameMatch: (a: unknown) => invoke('frame:setMatch', a),
  mergeFindings: (keep: string, merge: string[], reason: string) => invoke('finding:merge', { keep, merge, reason }),
  dismissMerge: (keep: string) => invoke('merge:dismiss', keep),
  exportReport: (pendingEdits: number) => invoke('report:export', { pendingEdits }),
  prepareFigma: () => invoke('figma:prepare'),
  publishFigma: (findingIds: string[], pendingEdits: number) => invoke('figma:publish', { findingIds, confirmed: true, pendingEdits }),
  resolveFigma: (findingId: string, posted: boolean) => invoke('figma:resolve', { findingId, posted }),
  openExternal: (url: string) => invoke('shell:openExternal', url),
  onProgress: on('run:progress'),
  onFinished: on('run:finished'),
  onError: on('run:error'),
  onAwaitingLogin: on('run:awaitingLogin'),
  onInstallProgress: on('browser:installProgress'),
});
