const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recorderAPI', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (partial) => ipcRenderer.invoke('config:set', partial),
  selectFolder: () => ipcRenderer.invoke('folder:select'),
  openFolder: (folderPath) => ipcRenderer.invoke('folder:open', folderPath),
  revealFile: (filePath) => ipcRenderer.invoke('file:reveal', filePath),
  listRecordings: () => ipcRenderer.invoke('recordings:list'),
  startRecording: (options) => ipcRenderer.invoke('recorder:start', options),
  sendChunk: (arrayBuffer) => ipcRenderer.invoke('recorder:chunk', arrayBuffer),
  stopRecording: () => ipcRenderer.invoke('recorder:stop'),
  summarizeTranscript: (payload) => ipcRenderer.invoke('ai:summarize', payload),
  polishTranscript: (payload) => ipcRenderer.invoke('ai:polish', payload),
  saveMarkdown: (payload) => ipcRenderer.invoke('ai:save-markdown', payload),
  toggleCaptionWindow: () => ipcRenderer.invoke('caption:toggle'),
  hideCaptionWindow: () => ipcRenderer.invoke('caption:hide'),
  onTranscriptSegment: (cb) => ipcRenderer.on('ai:transcript-segment', (_e, data) => cb(data)),
  onSttStatus: (cb) => ipcRenderer.on('ai:stt-status', (_e, data) => cb(data)),
  onCaptionUpdate: (cb) => ipcRenderer.on('caption:update', (_e, data) => cb(data)),
  onCaptionVisibility: (cb) => ipcRenderer.on('caption:visibility', (_e, visible) => cb(visible)),
});
