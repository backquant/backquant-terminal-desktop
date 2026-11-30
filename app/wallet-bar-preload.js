// The wallet bar's only bridge (sandboxed): its two buttons, and the words it shows.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('walletBar', {
  cancel: () => ipcRenderer.send('bq-wallet-bar', 'cancel'),
  reopen: () => ipcRenderer.send('bq-wallet-bar', 'reopen'),
  onState: (fn) => ipcRenderer.on('bq-wallet-bar-state', (_e, state) => fn(state)),
});
