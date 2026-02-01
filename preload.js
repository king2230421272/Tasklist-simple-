const { ipcRenderer, contextBridge } = require('electron');

// 使用 contextBridge 安全地暴露 IPC 方法到渲染进程
contextBridge.exposeInMainWorld('electronAPI', {
  hideTaskbarIcon: () => ipcRenderer.send('hide-taskbar-icon'),
  setPinned: (isPinned) => ipcRenderer.send('set-pinned', isPinned),

  minimizeWindow: () => ipcRenderer.send('minimize-window'),

  // 返回新窗口的 windowId（Promise<string>）
  createNewWindow: () => ipcRenderer.invoke('create-new-window'),

  focusWindow: (windowId) => ipcRenderer.send('focus-window', windowId),
  openWindow: (windowId) => ipcRenderer.send('open-window', windowId)
});