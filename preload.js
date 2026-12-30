const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recorderAPI', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (partial) => ipcRenderer.invoke('config:set', partial),
  selectFolder: () => ipcRenderer.invoke('folder:select'),
  openFolder: (folderPath) => ipcRenderer.invoke('folder:open', folderPath),
  revealFile: (filePath) => ipcRenderer.invoke('file:reveal', filePath),
  openNotebook: (payload) => ipcRenderer.invoke('notebook:open', payload),
  getNotebookQueue: () => ipcRenderer.invoke('notebook:queue-get'),
  syncNotebookQueue: () => ipcRenderer.invoke('notebook:queue-sync'),
  getLocalAiStatus: () => ipcRenderer.invoke('local-ai:status'),
  selectLocalAiDir: () => ipcRenderer.invoke('local-ai:select-dir'),
  listRecordings: () => ipcRenderer.invoke('recordings:list'),
  startRecording: (options) => ipcRenderer.invoke('recorder:start', options),
  sendChunk: (arrayBuffer) => ipcRenderer.invoke('recorder:chunk', arrayBuffer),
  stopRecording: () => ipcRenderer.invoke('recorder:stop'),
  toggleCaptionWindow: () => ipcRenderer.invoke('caption:toggle'),
  hideCaptionWindow: () => ipcRenderer.invoke('caption:hide'),
  onTranscriptSegment: (cb) => ipcRenderer.on('ai:transcript-segment', (_e, data) => cb(data)),
  onSttStatus: (cb) => ipcRenderer.on('ai:stt-status', (_e, data) => cb(data)),
  onCaptionUpdate: (cb) => ipcRenderer.on('caption:update', (_e, data) => cb(data)),
  onCaptionVisibility: (cb) => ipcRenderer.on('caption:visibility', (_e, visible) => cb(visible)),
});
