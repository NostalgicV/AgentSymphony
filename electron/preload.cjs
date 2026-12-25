const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbenchDesktop', {
  isElectron: true,
  pickDirectory: () => ipcRenderer.invoke('workbench:pickDirectory'),
  openPath: targetPath => ipcRenderer.invoke('workbench:openPath', targetPath),
  showInFolder: targetPath => ipcRenderer.invoke('workbench:showInFolder', targetPath),
  saveMarkdownFile: (defaultName, content) => ipcRenderer.invoke('workbench:saveMarkdownFile', { defaultName, content }),
  notify: (title, body) => ipcRenderer.invoke('workbench:notify', { title, body }),
});
