const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticketBar', {
  onView: (cb) => ipcRenderer.on('ticket-view', (e, view) => cb(view)),
  getView: () => ipcRenderer.invoke('ticket-view-get'),
  open: (ticketId) => ipcRenderer.send('ticket-open', ticketId),
  ack: (articleIds) => ipcRenderer.send('ticket-ack', articleIds),
});
