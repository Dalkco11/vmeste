# Вместе — протокол клиент ↔ сервер

Веб-приложение (PWA) для совместного просмотра: синхронный плеер, чат (эмодзи, реакции на
сообщения, ответы, лайк двойным касанием), всплывающие реакции поверх видео, загрузка своего
видео с телефона (с докачкой) и скачивание по ссылке на сервер (yt-dlp).

## Раскладка

```
vmeste/
  server/index.js        Node 20+, единственная зависимость `ws`
  public/                статика (клиент)
    index.html, app.css, manifest.webmanifest, sw.js, icons/
    js/app.js            UI, комнаты, чат, загрузка
    js/player.js         адаптеры плееров (HTML5 / HLS / YouTube)
    js/sync.js           часы и синхронизация позиции
  data/                  (создаётся сервером) rooms.json, media/, tmp/
```

## Окружение сервера

| env | по умолчанию | смысл |
|---|---|---|
| `PORT` | `3077` | HTTP + WS |
| `HOST` | `127.0.0.1` | адрес для listen |
| `DATA_DIR` | `<repo>/data` | rooms.json, media/, tmp/ (никогда не /tmp) |
| `PUBLIC_DIR` | `<repo>/public` | статика |
| `MAX_UPLOAD_GB` | `4` | лимит одного файла |
| `MEDIA_CAP_GB` | `8` | лимит всей папки media |
| `FFMPEG_WRAP` | пусто (→ `nice -n 15`) | префикс команды ffmpeg, в проде `systemd-run --scope -q -p CPUQuota=100% -p MemoryMax=700M nice -n 15` |
| `YTDLP_BIN` | `yt-dlp` | путь к yt-dlp |
| `YTDLP_COOKIES` | пусто | файл cookies для yt-dlp |

## HTTP

- `GET /api/health` → `{ok:true}`
- `POST /api/rooms` → `{code}`. Код: 6 символов из `abcdefghjkmnpqrstuvwxyz23456789`.
- `GET /api/rooms/:code` → `200 {code}` или `404`.
- Загрузка с докачкой:
  - `POST /api/upload/init` JSON `{room, clientId, name, size}` → `{mediaId, received:0, chunk:8388608}`;
    `413 {error}` если файл > 4 ГБ, превышен общий лимит или свободного места < 2×size + 3 ГБ.
  - `PUT /api/upload/<mediaId>?offset=N` — тело = кусок файла (≤ 16 МБ). Если `N` ≠ уже принятым байтам → `409 {received}`. Иначе `200 {received}`.
    Когда принято всё — начинается обработка.
  - `GET /api/upload/<mediaId>` → `{received, size, status}` или `404`.
- `POST /api/fetch` JSON `{room, clientId, url}` → `{mediaId}` — сервер скачивает видео через yt-dlp
  (YouTube, VK, Rutube и т.д.), дальше та же обработка.
- `GET /media/<mediaId>.mp4` — готовое видео, `Range` (206). В проде отдаёт nginx. `mediaId` — 32 hex.
- `GET /r/<code>` и любые пути без расширения → `index.html`.

## WebSocket `/ws`

JSON-объекты с полем `t`. Время сервера — `Date.now()` (мс).

### Клиент → сервер

| t | поля | что делает сервер |
|---|---|---|
| `join` | `room, clientId, name, color` | добавляет участника (старый сокет с тем же `clientId` закрывается). Ответ `welcome` или `error room_not_found`. Остальным — `members`. |
| `ping` | `c` | `pong {c, s}` |
| `chat` | `text` (≤ 2000), `replyTo?` (id сообщения) | сохраняет (последние 300), всем `chat` |
| `react` | `msgId, emoji` | переключает реакцию этого `clientId` на сообщении, всем `msgReact` |
| `source` | `source: {kind:'youtube', videoId, title?}` или `{kind:'url', url, title?}` | новый источник, `playing:false, position:0`; всем `state` `action:'source'` |
| `control` | `action:'play'\|'pause'\|'seek', position, playing, seq` | если `seq` ≠ `state.seq` — не применяет и шлёт автору `state` с `action:'reject'`. Иначе `position, playing, updatedAt=now, seq++`, всем `state` |
| `reaction` | `emoji` | всем `reaction` (всплывающий смайл поверх видео) |
| `profile` | `name, color` | всем `members` |

### Сервер → клиент

| t | поля |
|---|---|
| `welcome` | `you`, `serverTime`, `room: {code, state, messages, members, uploads}` |
| `state` | `state`, `action` (`play`/`pause`/`seek`/`source`/`reject`), `by: {id, name} \| null` |
| `members` | `members` |
| `chat` | `msg` |
| `msgReact` | `msgId, reactions` |
| `pong` | `c, s` |
| `reaction` | `from: {id, name, color}`, `emoji` |
| `upload` | `mediaId, title, status: 'uploading'\|'downloading'\|'processing'\|'ready'\|'error', progress (0..1), error?, by: {name}` |
| `error` | `code, message` |

### Структуры

```js
state  = { source: null | Source, playing, position /*сек*/, updatedAt /*мс сервера*/, rate: 1, seq }
Source = { kind: 'youtube', videoId, title }
       | { kind: 'url',  url, title }
       | { kind: 'file', url: '/media/<id>.mp4', mediaId, title, duration }
member = { id, clientId, name, color }
msg    = { id, kind: 'user'|'system', clientId?, name?, color?, text, ts,
           replyTo: null | { id, name, text /*≤140*/ },
           reactions: { [emoji]: [clientId, ...] } }
```

Ожидаемая позиция: `position + (playing ? (serverNow - updatedAt)/1000 * rate : 0)`,
`serverNow = Date.now() + clockOffset` (offset — медиана по пингам с наименьшим RTT).

## Обработка видео

1. Байты → `tmp/<mediaId>.part` (загрузка) или yt-dlp → `tmp/<mediaId>.*`.
2. `ffprobe`. Копируется без перекодирования: h264 8 бит; hevc 8 бит (`yuv420p`) без Dolby Vision. Аудио `aac`/`mp3`/нет.
3. Контейнер mp4/mov и всё совместимо → просто переименовать. Видео совместимо, остальное нет → ремукс
   (`-c:v copy`, `-tag:v hvc1` для hevc, аудио copy или aac). Иначе — перекодирование
   `libx264 veryfast crf 23 yuv420p`, не выше 720p, aac 160k. Всегда один ffmpeg за раз.
4. Готово → `media/<mediaId>.mp4`, комната переключается на этот источник.

Очистка: раз в час и перед загрузкой — `media/` без ссылок из комнат старше 6 ч, любые старше 3 дней; `tmp/` старше 12 ч;
комнаты без активности 30 дней.
