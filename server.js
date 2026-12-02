const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, proto, generateWAMessageFromContent, downloadMediaMessage } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');
const fs = require('fs');

const SESSION_DIR = path.join(os.homedir(), '.whatsapp-mcp', 'session');
const QR_FILE = path.join(os.homedir(), '.whatsapp-mcp', 'qr.png');
const MEDIA_DIR = path.join(os.homedir(), '.whatsapp-mcp', 'media');
const LOCK_FILE = path.join(os.homedir(), '.whatsapp-mcp', 'mcp.lock');

// ---------------------------------------------------------------------------
// Candado de instancia única.
//
// Motivo: dos procesos de este servidor abiertos a la vez sobre el mismo
// SESSION_DIR abren dos clientes Baileys con las mismas credenciales; WhatsApp
// detecta un conflicto de dispositivo y revoca/desplaza el vínculo, dejando la
// sesión corrupta y sin entrega real de mensajes. Para impedirlo, antes de
// abrir el socket se toma un fichero-llave en exclusiva. Si ya hay otra
// instancia viva, este proceso termina sin tocar la sesión.
// ---------------------------------------------------------------------------
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM indica que el proceso existe pero no tenemos permiso para señalizarlo.
    return error && error.code === 'EPERM';
  }
}

function acquireSingleInstanceLock() {
  try {
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  } catch (error) {
    // El directorio puede existir ya; cualquier otro fallo se resuelve al abrir el lock.
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // 'wx' falla si el fichero existe y garantiza exclusión entre procesos.
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        return false;
      }
      // Ya hay lock: comprobar si su dueño sigue vivo.
      let owner = NaN;
      try {
        owner = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10);
      } catch (readError) {
        owner = NaN;
      }
      if (owner && owner !== process.pid && pidAlive(owner)) {
        process.stderr.write(
          `[whatsapp-mcp] Otra instancia ya está activa (PID ${owner}); se omite este arranque para no romper el vínculo de WhatsApp.\n`
        );
        return false;
      }
      // Lock huérfano (el dueño ya no existe): eliminarlo y reintentar una vez.
      try {
        fs.unlinkSync(LOCK_FILE);
      } catch (unlinkError) {
        // Si no se puede borrar, el siguiente intento volverá a fallar.
      }
    }
  }
  return false;
}

function releaseSingleInstanceLock() {
  try {
    const owner = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10);
    if (owner === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch (error) {
    // Sin lock o ya retirado: nada que hacer.
  }
}

if (!acquireSingleInstanceLock()) {
  // Salida limpia: no se abre un segundo socket sobre la misma sesión.
  process.exit(0);
}

process.on('exit', releaseSingleInstanceLock);
process.on('SIGINT', () => {
  releaseSingleInstanceLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  releaseSingleInstanceLock();
  process.exit(0);
});

let sock = null;
let isReady = false;
let qrAvailable = false;
let ownLid = null;

// Buffer de mensajes recientes (entrantes y propios) para las herramientas de lectura.
// Baileys 7 no expone loadMessages; se captura aquí lo que llega por messages.upsert.
const messageBuffer = [];
const MAX_BUFFER = 200;

function bufferMessage(msg) {
  if (!msg || !msg.key) return;
  messageBuffer.push(msg);
  if (messageBuffer.length > MAX_BUFFER) messageBuffer.shift();
}

function filterBuffer(jid) {
  if (!jid) return messageBuffer;
  const digits = jid.replace(/[^0-9]/g, '');
  return messageBuffer.filter((m) => {
    if (!m.key) return false;
    const rj = String(m.key.remoteJid || '');
    if (rj === jid || rj === ownLid) return true;
    if (m.key.participant === jid || m.key.participant === ownLid) return true;
    const rjDigits = rj.replace(/[^0-9]/g, '');
    return !!(digits && (rjDigits.endsWith(digits) || digits.endsWith(rjDigits)));
  });
}

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac',
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip'
};

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
  'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/aac': 'aac',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'application/pdf': 'pdf', 'text/plain': 'txt'
};

function inferMimetype(filePath) {
  const ext = path.extname(String(filePath || '')).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function messageBody(msg) {
  const m = msg.message || {};
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage) return m.extendedTextMessage.text || '';
  if (m.imageMessage) return m.imageMessage.caption || '';
  if (m.videoMessage) return m.videoMessage.caption || '';
  if (m.documentMessage) return m.documentMessage.caption || '';
  if (m.buttonsMessage) return m.buttonsMessage.contentText || '';
  if (m.interactiveMessage) return (m.interactiveMessage.body && m.interactiveMessage.body.text) || '';
  if (m.templateMessage && m.templateMessage.hydratedTemplate) {
    const t = m.templateMessage.hydratedTemplate;
    return t.hydratedContentText || t.hydratedTitleText || '';
  }
  if (m.listMessage) return m.listMessage.description || m.listMessage.title || '';
  return '';
}

function mediaInfo(msg) {
  const m = msg.message || {};
  if (m.imageMessage) return { type: 'image', mimeType: m.imageMessage.mimetype, fileName: m.imageMessage.caption || null };
  if (m.videoMessage) return { type: 'video', mimeType: m.videoMessage.mimetype, fileName: m.videoMessage.caption || null };
  if (m.audioMessage) return { type: 'audio', mimeType: m.audioMessage.mimetype, fileName: null };
  if (m.documentMessage) return { type: 'document', mimeType: m.documentMessage.mimetype, fileName: m.documentMessage.fileName || null };
  if (m.stickerMessage) return { type: 'sticker', mimeType: m.stickerMessage.mimetype, fileName: null };
  return null;
}

function extractButtons(msg) {
  const m = msg.message || {};
  if (m.interactiveMessage) {
    const im = m.interactiveMessage;
    const btns = (im.nativeFlowMessage && im.nativeFlowMessage.buttons) || [];
    return btns.map((b) => {
      try { const p = JSON.parse(b.buttonParamsJson); return { id: p.id, text: p.display_text }; }
      catch (e) { return { id: b.name || '', text: b.name || '' }; }
    }).filter((b) => b.id || b.text);
  }
  if (m.buttonsMessage) {
    return (m.buttonsMessage.buttons || []).map((b) => ({ id: b.buttonId, text: b.buttonText && b.buttonText.displayText }));
  }
  if (m.templateMessage) {
    const h = m.templateMessage.hydratedTemplate || {};
    return (h.hydratedButtons || []).map((b) => {
      if (b.quickReplyButton) return { id: b.quickReplyButton.id, text: b.quickReplyButton.displayText };
      if (b.urlButton) return { id: b.urlButton.url, text: b.urlButton.displayText, kind: 'url' };
      if (b.callButton) return { id: b.callButton.phoneNumber, text: b.callButton.displayText, kind: 'call' };
      return null;
    }).filter(Boolean);
  }
  if (m.listMessage) {
    const rows = [];
    for (const s of m.listMessage.sections || []) for (const r of s.rows || []) rows.push({ id: r.rowId, text: r.title });
    return rows;
  }
  return [];
}

function buttonKind(msg) {
  const m = msg.message || {};
  if (m.interactiveMessage || m.buttonsMessage) return 'plain';
  if (m.templateMessage) return 'template';
  if (m.listMessage) return 'list';
  return null;
}

async function startClient() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    auth: state,
    browser: ['whatsapp-mcp', 'Chrome', '1.0'],
    printQRInTerminal: false,
    connectTimeoutMs: 60000,
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      qrAvailable = true;
      isReady = false;
      QRCode.toFile(QR_FILE, qr, { width: 600, margin: 2 }).catch(() => {});
      sendEvent({ type: 'qr' });
    }
    if (connection === 'open') {
      isReady = true;
      qrAvailable = false;
      ownLid = sock.user && sock.user.id ? String(sock.user.id).replace(/:\d+@/, '@') : null;
      sendEvent({ type: 'ready', message: 'WhatsApp conectado' });
    }
    if (connection === 'close') {
      isReady = false;
      const code = lastDisconnect && lastDisconnect.error ? lastDisconnect.error.output.statusCode : 0;
      sendEvent({ type: 'disconnected', reason: 'code ' + code });
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(() => startClient().catch(() => {}), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', (m) => {
    for (const msg of m.messages) {
      bufferMessage(msg);
      if (!msg.key || msg.key.fromMe) continue;
      sendEvent({ type: 'message', from: msg.key.remoteJid, body: messageBody(msg).slice(0, 200) });
    }
  });
}

function sendEvent(data) {
  const msg = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data } });
  process.stdout.write(msg + '\n');
}

const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
let buffer = '';

rl.on('line', async (line) => {
  buffer += line;
  let msg;
  try { msg = JSON.parse(buffer); buffer = ''; } catch (e) { return; }

  const id = msg.id;
  try {
    if (msg.method === 'initialize') {
      respond(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'whatsapp-mcp', version: '4.0.0' } });
    } else if (msg.method === 'notifications/initialized') {
      startClient().catch((e) => sendEvent({ type: 'error', message: e.message }));
      respond(id, null);
    } else if (msg.method === 'tools/list') {
      respond(id, { tools: toolsList() });
    } else if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      if (name === 'whatsapp_status') {
        const status = !sock ? 'stopped' : isReady ? 'connected' : qrAvailable ? 'waiting_qr' : 'connecting';
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ status }) }] });
      } else if (name === 'whatsapp_get_qr') {
        if (qrAvailable) respond(id, { content: [{ type: 'text', text: JSON.stringify({ qrFile: QR_FILE }) }] });
        else if (isReady) respond(id, { content: [{ type: 'text', text: JSON.stringify({ error: 'Ya conectado' }) }] });
        else respond(id, { content: [{ type: 'text', text: JSON.stringify({ error: 'No hay QR disponible todavía. Espera unos segundos y reintenta.' }) }] });
      } else if (name === 'whatsapp_send_message') {
        requireReady();
        const jid = toJid(args.to);
        const result = await sock.sendMessage(jid, { text: args.message });
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'sent', id: result && result.key ? String(result.key.id) : null, to: args.to }) }] });
      } else if (name === 'whatsapp_send_media') {
        requireReady();
        const jid = toJid(args.to);
        const tipo = args.type || 'document';
        let buf;
        if (args.filePath) buf = fs.readFileSync(args.filePath);
        else if (args.url) buf = Buffer.from(await (await fetch(args.url)).arrayBuffer());
        else throw new Error('Necesitas filePath o url');
        let content;
        if (tipo === 'image') content = { image: buf, caption: args.caption, mimetype: args.mimetype || inferMimetype(args.filePath || args.url) };
        else if (tipo === 'video') content = { video: buf, caption: args.caption, mimetype: args.mimetype || inferMimetype(args.filePath || args.url) };
        else if (tipo === 'audio') content = { audio: buf, mimetype: 'audio/mp4', ptt: args.ptt !== false, seconds: args.seconds };
        else content = { document: buf, mimetype: args.mimetype || inferMimetype(args.filePath || args.url), fileName: args.fileName || path.basename(String(args.filePath || args.url || 'file')), caption: args.caption };
        const result = await sock.sendMessage(jid, content);
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'sent', type: tipo, id: result && result.key ? String(result.key.id) : null, to: args.to }) }] });
      } else if (name === 'whatsapp_send_buttons') {
        requireReady();
        const jid = toJid(args.to);
        const buttons = (args.buttons || []).map((b) => ({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: b.text, id: b.id }) }));
        const content = proto.Message.fromObject({
          viewOnceMessage: {
            message: {
              messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
              interactiveMessage: {
                body: { text: args.text },
                footer: { text: args.footer || '' },
                header: { title: args.header || '', subtitle: '', hasMediaAttachment: false },
                nativeFlowMessage: {
                  buttons,
                  messageParamsJson: JSON.stringify({ from: 'api', templateId: '' })
                }
              }
            }
          }
        });
        const wa = generateWAMessageFromContent(jid, content, { userJid: sock.user.id });
        const bizNode = {
          tag: 'biz',
          attrs: {
            actual_actors: '2',
            host_storage: '2',
            privacy_mode_ts: Math.floor(Date.now() / 1000).toString()
          },
          content: [
            { tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] },
            { tag: 'quality_control', attrs: { source_type: 'third_party' } }
          ]
        };
        await sock.relayMessage(jid, wa.message, { messageId: wa.key.id, additionalNodes: [bizNode] });
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'sent', buttons: buttons.length, to: args.to }) }] });
      } else if (name === 'whatsapp_get_messages') {
        requireReady();
        const jid = args.to ? toJid(args.to) : null;
        const msgs = filterBuffer(jid).slice(-(args.limit || 20));
        const lista = msgs.map((m) => {
          const media = mediaInfo(m);
          const btns = extractButtons(m);
          return {
            id: m.key && m.key.id,
            from: m.key && m.key.fromMe ? 'yo' : (m.key && m.key.remoteJid),
            body: messageBody(m),
            ts: m.messageTimestamp || null,
            media: media || null,
            buttons: btns.length ? btns : null
          };
        });
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ total: messageBuffer.length, messages: lista }) }] });
      } else if (name === 'whatsapp_download_media') {
        requireReady();
        const jid = args.to ? toJid(args.to) : null;
        const msgs = filterBuffer(jid);
        const target = args.messageId
          ? msgs.find((m) => m.key && m.key.id === args.messageId)
          : [...msgs].reverse().find((m) => mediaInfo(m));
        if (!target || !mediaInfo(target)) throw new Error('No se encontró un mensaje con media en el buffer');
        const buf = await downloadMediaMessage(target);
        const info = mediaInfo(target);
        const ext = EXT_BY_MIME[info.mimeType] || 'bin';
        const nombre = (info.type === 'document' && info.fileName) ? info.fileName : `${target.key.id}.${ext}`;
        fs.mkdirSync(MEDIA_DIR, { recursive: true });
        const out = path.join(MEDIA_DIR, nombre);
        fs.writeFileSync(out, buf);
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ path: out, type: info.type, mimeType: info.mimeType, size: buf.length }) }] });
      } else if (name === 'whatsapp_press_button') {
        requireReady();
        const jid = args.to ? toJid(args.to) : null;
        const msgs = filterBuffer(jid);
        const target = args.messageId
          ? msgs.find((m) => m.key && m.key.id === args.messageId)
          : [...msgs].reverse().find((m) => buttonKind(m));
        if (!target || !buttonKind(target)) throw new Error('No se encontró un mensaje con botones en el buffer');
        const kind = buttonKind(target);
        const buttons = extractButtons(target);
        const elegido = buttons.find((b) => b.id === args.buttonId) || buttons.find((b) => b.text === args.buttonText) || buttons[0];
        if (!elegido) throw new Error('No se pudo identificar el botón a pulsar');
        if (kind === 'list') {
          await sock.sendMessage(jid, { listReply: { title: args.title || 'Reply', singleSelectReply: { selectedRowId: elegido.id } } });
        } else {
          await sock.sendMessage(jid, { buttonReply: { displayText: elegido.text || '', id: elegido.id || '', index: 0 }, type: kind === 'template' ? 'template' : 'plain' });
        }
        respond(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'pressed', kind, buttonId: elegido.id, buttonText: elegido.text, to: args.to }) }] });
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }
    }
  } catch (e) {
    respond(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
  }
});

function requireReady() {
  if (!isReady || !sock) throw new Error('WhatsApp no conectado. Escanea el QR primero.');
}

function toJid(to) {
  return String(to).includes('@') ? String(to) : String(to) + '@s.whatsapp.net';
}

function toolsList() {
  return [
    {
      name: 'whatsapp_status',
      description: 'Estado de la conexión WhatsApp. Devuelve si está conectado, esperando QR o desconectado.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_get_qr',
      description: 'Obtiene la ruta del QR (PNG) para escanear desde el móvil y vincular WhatsApp',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_send_message',
      description: 'Envía un mensaje de texto de WhatsApp a un número o contacto',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número en formato internacional sin + (ej. 34600123456) o JID' },
          message: { type: 'string', description: 'Texto del mensaje' }
        },
        required: ['to', 'message']
      }
    },
    {
      name: 'whatsapp_send_media',
      description: 'Envía un adjunto: imagen, documento, audio (nota de voz) o vídeo',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número internacional sin + o JID' },
          type: { type: 'string', enum: ['image', 'document', 'audio', 'video'], description: 'Tipo de adjunto' },
          filePath: { type: 'string', description: 'Ruta local del archivo a enviar' },
          url: { type: 'string', description: 'URL del archivo (alternativa a filePath)' },
          caption: { type: 'string', description: 'Texto que acompaña a la imagen/vídeo/documento' },
          fileName: { type: 'string', description: 'Nombre de archivo (documentos)' },
          ptt: { type: 'boolean', description: 'Para audio: true = nota de voz (por defecto true)' }
        },
        required: ['to', 'type']
      }
    },
    {
      name: 'whatsapp_send_buttons',
      description: 'Envía un mensaje con botonera interactiva (botones de respuesta rápida)',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número internacional sin + o JID' },
          text: { type: 'string', description: 'Texto del mensaje' },
          footer: { type: 'string', description: 'Pie opcional' },
          header: { type: 'string', description: 'Título de cabecera opcional' },
          buttons: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] }, description: 'Lista de botones { id, text }' }
        },
        required: ['to', 'text', 'buttons']
      }
    },
    {
      name: 'whatsapp_get_messages',
      description: 'Obtiene los últimos mensajes de un chat, con metadatos de adjuntos y botoneras',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número internacional sin + o JID (si se omite, devuelve todos los chats)' },
          limit: { type: 'number', description: 'Número de mensajes (por defecto 20)' }
        }
      }
    },
    {
      name: 'whatsapp_download_media',
      description: 'Descarga el adjunto de un mensaje (imagen/documento/audio/vídeo) a un archivo local',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número internacional sin + o JID' },
          messageId: { type: 'string', description: 'Id del mensaje (si se omite, descarga el último con adjunto)' }
        },
        required: ['to']
      }
    },
    {
      name: 'whatsapp_press_button',
      description: 'Pulsa un botón de una botonera recibida (responde al mensaje interactivo)',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Número internacional sin + o JID' },
          messageId: { type: 'string', description: 'Id del mensaje con la botonera' },
          buttonId: { type: 'string', description: 'Id del botón a pulsar' },
          buttonText: { type: 'string', description: 'Texto del botón (alternativa a buttonId)' }
        },
        required: ['to']
      }
    }
  ];
}

function respond(id, result) {
  const res = { jsonrpc: '2.0', id };
  if (result) res.result = result;
  else res.result = {};
  process.stdout.write(JSON.stringify(res) + '\n');
}

// Mantener vivo
setInterval(() => {}, 60000);
