const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');

(async () => {
  const { state, saveCreds } = await useMultiFileAuthState('C:/Users/David/.whatsapp-mcp/session');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    syncFullHistory: false
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (update) => {
    if (update.connection) console.log('CONNECTION=' + update.connection);
    if (update.qr) console.log('QR_RECEIVED');
    if (update.lastDisconnect) {
      const code = update.lastDisconnect.error && update.lastDisconnect.error.output
        ? update.lastDisconnect.error.output.statusCode
        : '';
      console.log('DISCONNECT=' + code);
    }
  });
  setTimeout(() => {
    console.log('EXIT_PROBE');
    process.exit(0);
  }, 15000);
})();
