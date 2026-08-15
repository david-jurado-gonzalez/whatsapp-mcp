# whatsapp-mcp

Servidor MCP de WhatsApp basado en [Baileys](https://github.com/WhiskeySockets/Baileys) (WebSocket, sin navegador). Expone WhatsApp como herramientas de Model Context Protocol para que cualquier IA agéntica (opencode, Claude, Cursor, etc.) pueda enviar y recibir mensajes, adjuntos y botoneras interactivas.

Se conecta como **dispositivo vinculado** (WhatsApp Web) mediante QR: no usa la API de WhatsApp Business, no requiere número virtual y funciona con una cuenta personal o de empresa.

## Características

- Envío de texto, imágenes, documentos, audio (nota de voz) y vídeo.
- Envío de botoneras interactivas (botones de respuesta rápida).
- Lectura de mensajes con metadatos de adjuntos y botones.
- Descarga de adjuntos recibidos (imagen, documento, audio, vídeo).
- Pulsar un botón de una botonera recibida (interactive, template o lista).
- Sesión persistente (no hay que volver a escanear el QR entre ejecuciones).
- Sin dependencia de navegador ni de la versión de WhatsApp Web.

## Herramientas

| Herramienta | Dirección | Descripción |
|---|---|---|
| `whatsapp_status` | — | Estado de la conexión: `stopped`, `connecting`, `waiting_qr`, `connected` |
| `whatsapp_get_qr` | — | Ruta del QR (PNG) para vincular el dispositivo |
| `whatsapp_send_message` | salida | Envía un mensaje de texto |
| `whatsapp_send_media` | salida | Envía un adjunto: imagen, documento, audio (nota de voz) o vídeo |
| `whatsapp_send_buttons` | salida | Envía un mensaje con botonera interactiva |
| `whatsapp_get_messages` | entrada | Lee los últimos mensajes de un chat, con metadatos de adjuntos y botones |
| `whatsapp_download_media` | entrada | Descarga el adjunto de un mensaje a disco |
| `whatsapp_press_button` | entrada | Pulsa un botón de una botonera recibida |

## Requisitos

- Node.js 18 o superior (probado con Node 22).
- Una cuenta de WhatsApp y un móvil para escanear el QR.

## Instalación

```bash
git clone <url-del-repo>
cd whatsapp-mcp
npm install
```

No se necesita Chromium ni descargar navegadores: Baileys habla directamente por WebSocket con los servidores de WhatsApp.

## Configuración en opencode

Añadir el servidor al archivo de configuración de MCP. En opencode, en `~/.config/opencode/opencode.jsonc` (o `opencode.json`):

```jsonc
{
  "mcp": {
    "whatsapp": {
      "type": "local",
      "command": ["node", "C:\\Users\\<tu-usuario>\\Documents\\Salesforce\\mcp\\whatsapp-mcp\\server.js"],
      "enabled": true
    }
  }
}
```

Sustituir `<tu-usuario>` por la ruta real. Tras añadirla, reiniciar opencode para que cargue el servidor.

Para otros clientes MCP (Claude Desktop, Cursor, etc.), configurar el mismo comando `node <ruta>/server.js` según la sintaxis del cliente. El servidor usa transporte estándar MCP sobre stdio.

## Vinculación del dispositivo (primera vez)

1. Reiniciar opencode (o el cliente MCP) con la sesión limpia.
2. Llamar a `whatsapp_get_qr`, que devuelve la ruta del PNG ya generado (`~/.whatsapp-mcp/qr.png`).
3. En el móvil: WhatsApp → Ajustes → Dispositivos vinculados → Vincular un dispositivo, y escanear el QR.
4. El QR caduca en unos 60 s; si expira, volver a llamar a `whatsapp_get_qr`.

La sesión queda guardada, así que las siguientes ejecuciones reconectan solas, sin QR.

## Uso

Los números se pasan en formato internacional sin `+` (p. ej. `34665581954`); el servidor los convierte a JID (`34665581954@s.whatsapp.net`). También se admite un JID completo.

**Enviar texto**

```json
{ "to": "34665581954", "message": "Hola" }
```

**Enviar una imagen / documento / audio / vídeo**

```json
{ "to": "34665581954", "type": "image", "filePath": "C:/fotos/foto.png", "caption": "Mira esto" }
{ "to": "34665581954", "type": "document", "filePath": "C:/docs/informe.pdf", "fileName": "informe.pdf" }
{ "to": "34665581954", "type": "audio", "filePath": "C:/audio/nota.m4a", "ptt": true }
{ "to": "34665581954", "type": "video", "filePath": "C:/video/clip.mp4" }
```

`type` puede ser `image`, `document`, `audio` o `video`. Para audio, `ptt: true` (por defecto) lo envía como nota de voz. Se admite `url` en lugar de `filePath` para enviar desde una URL.

**Enviar una botonera**

```json
{
  "to": "34665581954",
  "text": "¿Confirmas la cita?",
  "footer": "Responde con un botón",
  "buttons": [
    { "id": "si", "text": "Sí" },
    { "id": "no", "text": "No" }
  ]
}
```

**Leer mensajes**

```json
{ "to": "34665581954", "limit": 20 }
```

Devuelve una lista de mensajes con `id`, `from`, `body`, `ts` y, si aplica, `media` (tipo y MIME) y `buttons` (id/texto de cada botón).

**Descargar un adjunto**

```json
{ "to": "34665581954", "messageId": "3EB0CCA022603700E76255" }
```

Si se omite `messageId`, descarga el último mensaje con adjunto. Los archivos se guardan en `~/.whatsapp-mcp/media/`.

**Pulsar un botón recibido**

```json
{ "to": "34665581954", "messageId": "ABC...", "buttonId": "si" }
```

`buttonId` (o `buttonText`) identifica el botón a pulsar; si se omiten, pulsa el primero. Funciona con botoneras interactive, template y listas.

## Arquitectura y funcionamiento

El servidor es un único proceso Node que habla MCP (JSON-RPC 2.0) por stdio. En el arranque (mensaje `notifications/initialized` de MCP) lanza Baileys:

- `makeWASocket` crea el socket WebSocket contra los servidores de WhatsApp.
- La sesión (credenciales del dispositivo vinculado) se guarda en `<repo>/session/` mediante `useMultiFileAuthState`.
- El QR se genera en el evento `connection.update` (`update.qr`) y se renderiza a PNG con `qrcode`.
- Los mensajes entrantes llegan por el evento `messages.upsert` y se reenvían como notificaciones MCP.

### Almacenamiento

Los datos de ejecución (no el código) viven en `~/.whatsapp-mcp/`, fuera del repositorio. Esto mantiene el repo limpio y evita chocar con el Acceso controlado a carpetas de Windows cuando el repo se clona dentro de `Documentos`.

| Ruta | Contenido |
|---|---|
| `~/.whatsapp-mcp/session/` | Credenciales del dispositivo vinculado (no versionar) |
| `~/.whatsapp-mcp/qr.png` | QR temporal para vincular |
| `~/.whatsapp-mcp/media/` | Adjuntos descargados |

La ruta base (`~/.whatsapp-mcp`) está definida en las constantes `SESSION_DIR`, `QR_FILE` y `MEDIA_DIR` al principio de `server.js`; se pueden cambiar para apuntarlas a otro lugar.

### Cómo añadir una herramienta

1. Añadir la definición a `toolsList()` (nombre, descripción y `inputSchema`).
2. Añadir una rama `else if (name === 'whatsapp_xxx')` en el manejador de `tools/call`, usando `sock` para la lógica y `respond(id, ...)` para devolver el resultado.

### Manejo de media

- **Envío**: se lee el archivo a `Buffer` (o se descarga desde `url` con `fetch`) y se pasa a `sock.sendMessage` con el tipo correspondiente (`image`, `document`, `audio` con `ptt`, `video`). El MIME se infiere de la extensión o se pasa explícito.
- **Recepción**: el mensaje trae `imageMessage`/`documentMessage`/`audioMessage`/`videoMessage`; se descarga con `downloadMediaMessage`.

### Botoneras

WhatsApp distingue tres tipos de botoneras. El servidor los detecta y responde en consecuencia:

| Tipo en el mensaje recibido | Respuesta al pulsar |
|---|---|
| `interactiveMessage` / `buttonsMessage` | `buttonReply` con `type: 'plain'` → `buttonsResponseMessage` |
| `templateMessage` (botones rápidos de plantilla) | `buttonReply` con `type: 'template'` → `templateButtonReplyMessage` |
| `listMessage` (lista con secciones) | `listReply` → `listResponseMessage` |

Para **enviar** botoneras se construye un mensaje `interactiveMessage` con `nativeFlowMessage` (formato actual de WhatsApp) y se relaya.

## Por qué Baileys (historial)

La primera versión usaba `whatsapp-web.js` (navegador). Al actualizar WhatsApp su protocolo de vinculación, dejó de enlazar ("No se pudo vincular el dispositivo") incluso con QR recién generado. Se probó `wppconnect` (también con navegador), con el mismo problema y además escribía su sesión en el directorio de trabajo, chocando con el Acceso controlado a carpetas de Windows.

Baileys no usa navegador: habla WebSocket directamente, por lo que es inmune a los cambios de la versión de WhatsApp Web y vincula de forma fiable. Es la base actual del proyecto.

## Lecciones aprendidas

- El QR que devuelve Baileys es una cadena de texto; renderizarlo a imagen en el servidor (con `qrcode`), nunca transcribirlo a mano.
- El QR caduca en ~60 s y se regenera; si el escaneo falla, pedir un QR nuevo.
- La sesión vinculada es un secreto: mantener `session/` fuera del repositorio (`.gitignore`).
- Los mensajes de botonera se identifican por `buttonId`, no solo por texto; exponer ambos.
