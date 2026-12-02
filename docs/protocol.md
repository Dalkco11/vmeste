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
| `PUBLIC_URL` | `https://vmeste.20tps.bond` | внешний адрес (`/open/r`, источник SideStore) |
| `TELEGRAM_BOT_TOKEN` | пусто | токен бота; без него приём видео из Telegram отключён |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | база Bot API; в проде локальный `http://127.0.0.1:8081` |
| `TGAPI_DIR` | `<DATA_DIR>/tgapi` | `--dir` локального Bot API (для прогресса скачивания) |
| `TGAPI_TMP_DIR` | `<DATA_DIR>/tgapi-tmp` | `--temp-dir` локального Bot API |
| `GITHUB_REPO` | `Dalkco11/vmeste` | репозиторий, из релизов которого строится `/sidestore.json` |
| `GITHUB_API_BASE` | `https://api.github.com` | база GitHub API (для тестов) |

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
| `join` | `room, clientId, name, color, deviceKey?` | добавляет участника (старый сокет с тем же `clientId` закрывается). Ответ `welcome`, `error room_not_found` или `error bad_device` (см. «Секрет устройства»). Остальным — `members`. |
| `ping` | `c` | `pong {c, s}` |
| `chat` | `text` (≤ 2000), `replyTo?` (id сообщения) | сохраняет (последние 300), всем `chat` |
| `react` | `msgId, emoji` | переключает реакцию этого `clientId` на сообщении, всем `msgReact` |
| `source` | `source: {kind:'youtube', videoId, title?}` или `{kind:'url', url, title?}` | новый источник, `playing:false, position:0`; всем `state` `action:'source'` |
| `control` | `action:'play'\|'pause'\|'seek', position, playing, seq` | если `seq` ≠ `state.seq` — не применяет и шлёт автору `state` с `action:'reject'`. Иначе `position, playing, updatedAt=now, seq++`, всем `state` |
| `reaction` | `emoji` | всем `reaction` (всплывающий смайл поверх видео) |
| `profile` | `name, color` | всем `members` |
| `queue` | `op` + поля (ниже) | операция над очередью, всем `queue` (лимит частоты как у чата) |
| `next` | — | следующее из очереди становится текущим (`setSource`, с уведомлением); очередь пуста — видео убирается |
| `clear` | `reason?: 'ended'`, `seq?` | убирает текущее видео. `reason:'ended'` (авто после конца) применяется только при `seq == state.seq` и **переходит к следующему из очереди**, если оно есть. Без `reason` очередь не трогается |

### Сервер → клиент

| t | поля |
|---|---|
| `welcome` | `you`, `serverTime`, `room: {code, state, messages, members, uploads, queue}` |
| `state` | `state`, `action` (`play`/`pause`/`seek`/`source`/`reject`), `by: {id, name} \| null` |
| `members` | `members` |
| `chat` | `msg` |
| `msgReact` | `msgId, reactions` |
| `pong` | `c, s` |
| `reaction` | `from: {id, name, color}`, `emoji` |
| `upload` | `mediaId, title, status: 'uploading'\|'downloading'\|'processing'\|'ready'\|'error', progress (0..1), error?, by: {name}` |
| `queue` | `queue: [{id, source, by:{name}, at}]` (целиком, при каждом изменении) |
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

## Секрет устройства (`deviceKey`)

`clientId` публичен (виден всем в `members`/`msg`), поэтому push и привязка Telegram к комнате требуют ещё и секрета.
Клиент генерирует `deviceKey` (64 hex, случайный, в localStorage) и шлёт его в WS `join` и в каждый
вызов `/api/push/*` и `/api/tg/*`. Сервер хранит `clientId → sha256(deviceKey)` в `DATA_DIR/devices.json`
(до 2000 записей, вытесняются давно не заходившие).

- Первый `join` с ключом привязывает его. Другой ключ для того же `clientId` → `{t:'error', code:'bad_device'}`,
  входа нет (клиент должен сгенерировать новый `clientId`).
- `join` без ключа (старые PWA) работает, но push и ссылка на Telegram такому клиенту недоступны.
- `POST /api/push/subscribe|unsubscribe` требуют `{clientId, deviceKey}`; не совпало → `403 {error:'bad_device'}`.

## Telegram: видео в комнату

Бот принимает видео и включает его в комнате. Работает через локальный Bot API
(`telegram-bot-api --local`, файлы до 2 ГБ): `getFile` скачивает файл на диск и возвращает абсолютный
`file_path`. Long polling (`getUpdates`), offset и привязки чатов — в `DATA_DIR/tg.json`
(`chats: {chatId: {room, name}}`; старые `links` игнорируются). Уведомлений в Telegram нет — только web push.

- `GET /api/tg/info` → `{enabled, bot}`.
- `POST /api/tg/room-link {room, clientId, deviceKey}` → `{url:'https://t.me/<bot>?start=<token>', bot}`.
  Токен 32 символа base64url, одноразовый, 15 минут, в памяти. `403 bad_device`, `404 room_not_found`,
  `503 tg_disabled` (бот выключен или ещё не стартовал).
- Бот: `/start <token>` привязывает личный чат к комнате (чат → одна комната, повторная привязка переносит);
  `/stop` отвязывает; из непривязанного чата — подсказка «Открой комнату во «Вместе» → «Видео» → «Прислать видео в Telegram»».
- Из привязанного чата принимаются: `video`, `document` с `video/*` или расширением mp4/mkv/mov/avi/webm/m4v/ts/3gp
  (в том числе пересланные), и текст со ссылкой http(s). Файл > 2000 МБ отклоняется.
  Название: имя файла без расширения → подпись (≤ 120) → «Видео из Telegram».
- Файл: запись загрузки (`upload`, `by.name` = имя в Telegram, `via:'telegram'`) со статусом `downloading`;
  прогресс = прирост размера файлов в `TGAPI_DIR`+`TGAPI_TMP_DIR` / размер файла (раз в секунду, ≤ 0.99).
  После `getFile` файл переносится в `tmp/<mediaId>.part` и идёт в обычную очередь ffprobe/ремукс/перекодирование
  → `processing` → `ready` → комната переключается. Одно скачивание из Telegram за раз, остальные в очереди (до 5).
- Ссылка: тот же путь, что `POST /api/fetch` (защита от SSRF, yt-dlp, одно скачивание за раз).
- Статус в чате: одно сообщение «⏬ Скачиваю «…» N%» → «⚙️ Обрабатываю… N%» → «✅ Готово!…» / «❌ причина»;
  редактируется не чаще раза в 3 с (429 учитывается). Сообщения боту уходят не чаще 1 в секунду на чат.
- В WS-сообщении `upload` для таких загрузок есть поле `via: 'telegram'`.

## Мост для ссылок и обновления приложения

- `GET /open/r/<code>` (`code` по алфавиту комнат, иначе 404) — маленькая страница: кнопка `vmeste://r/<code>`,
  ссылка `/r/<code>`, одна автоматическая попытка открыть приложение. CSP без внешних ресурсов. Ссылка
  никогда не берётся из query.
- `GET /sidestore.json` — источник в формате AltStore. `versions[]` строятся из GitHub Releases `GITHUB_REPO`
  (без draft и prerelease; ассет `Vmeste-<X.Y.Z>-<build>.ipa` → `version`, `buildVersion`; новые первыми).
  Обновляется раз в 10 минут с ETag; последний удачный результат — в памяти и в `DATA_DIR/sidestore-cache.json`
  (отдаётся после рестарта и при сбоях GitHub; если ни разу не получили — `versions: []`).
  `Cache-Control: public, max-age=300`.
- `GET /api/app/ios` → `{version, build, date, notes, downloadURL}` самой новой версии или `{version:null}`.

## Android: APK с нашего сервера

CI прикладывает `Vmeste-<X.Y.Z>-<build>.apk` к тем же GitHub Releases (`GITHUB_REPO`), что и `.ipa`
(build — свой счётчик Android, versionCode). Тот же опрос релизов (раз в 10 минут, ETag, кэш в
`DATA_DIR/sidestore-cache.json`) собирает и список APK (без draft и prerelease, новые первыми:
semver, затем build).

- Зеркало: самый новый APK скачивается (редиректы, таймаут 10 мин, ≤ 200 МБ, по одному) в
  `DATA_DIR/apk/<имя>.part`; если число байт ≠ размеру ассета — файл удаляется; иначе переименовывается в
  `<имя>` и записывается в `DATA_DIR/apk/latest.json`. Хранятся 2 новейших, старые удаляются. Отдаются только
  полностью скачанные файлы из `latest.json`; остатки `.part` чистятся при старте.
- `GET /api/app/android` → `{version, build, size, date, notes, url}`, `url = {PUBLIC_URL}/dl/android/<имя>.apk`;
  `{version:null}`, пока ничего не скачано.
- `GET /dl/android/<имя>.apk` — файл (`application/vnd.android.package-archive`, `Content-Disposition: attachment`,
  `Range`, `Cache-Control: public, max-age=86400`); `GET /dl/android/latest.apk` → `302` на новейший. Остальные
  `/dl/...` по-прежнему отдаются из `PUBLIC_DIR`.
- `GET /android` — страница установки (кнопка «Скачать APK», версия и размер, три шага; «Скоро будет», пока нет файла).

## Очередь видео

`room.queue = [{id /*12 hex*/, source, by:{name}, at}]`, до 50 элементов, хранится в `rooms.json`, приходит в
`welcome.room.queue`, при любом изменении всем уходит `{t:'queue', queue}`. `source` — как `state.source`
(`youtube`, `url`, а для загруженных — `file`).

`{t:'queue', op, ...}` от клиента:
- `add {source, front?}` — `source` проверяется как в сообщении `source`. Если у комнаты **нет** текущего видео — оно
  сразу играет, в очередь не попадает. Иначе в конец (`front:true` — в начало).
- `addMany {sources:[…≤50]}` — то же по порядку; первое играет, если комната пуста.
- `remove {id}`, `move {id, to}` (индекс, обрезается), `play {id}` (становится текущим, из очереди убирается), `clearAll`.

Загрузка, `/api/fetch` и видео из Telegram, ставшие `ready`: если у комнаты есть текущее видео — в **конец** очереди
(`by` = загрузивший), иначе играют сразу. Ответ бота: «✅ Готово! Включил у вас в комнате.» или
«✅ Готово! Добавил в очередь (№N).». Сообщение `source` («играть сейчас») заменяет текущее видео и очередь не трогает.
Файлы из очереди не удаляются очисткой `media/`.

## Поиск YouTube (yt-dlp, без ключа)

- `GET /api/yt/search?q=` (1..120 символов) → `{items:[{videoId, title, channel, duration /*сек|null*/, thumb, live}]}`,
  `thumb = https://i.ytimg.com/vi/<id>/mqdefault.jpg`. Команда: `yt-dlp --no-config --flat-playlist -J --no-warnings
  [--js-runtimes $YTDLP_JS_RUNTIME] -- "ytsearch20:<q>"` (q — один аргумент, после `--`).
- `GET /api/yt/list?url=` — плейлист/канал YouTube (https; `youtube.com`, `www.`, `m.`, `music.`, `youtu.be`; нужен
  `list=`, `/playlist`, `/@…` или `/channel/…`) → `{title, items}` (до 200; для канала берётся вкладка `/videos`).
  Иначе `400 {error}`.
- Таймаут yt-dlp 25 с, не больше 2 одновременно (остальные ждут, очередь ≤ 10), кэш 10 минут, до 10 запросов в минуту
  с IP (за nginx берётся `X-Real-IP`) → `429`. Сбой → `502 {error:'Поиск YouTube не ответил, попробуй ещё раз'}`.

## iOS: IPA с нашего сервера

Тот же опрос релизов и тот же механизм зеркала, что у Android, но для `Vmeste-<X.Y.Z>-<build>.ipa` → `DATA_DIR/ipa/`
(проверка размера, `.part` → rename, 2 новейших, ≤ 200 МБ, по одному, метаданные в `DATA_DIR/ipa/latest.json`,
остатки `.part` чистятся при старте). Причина: Safari получал битый IPA с GitHub.

- `GET /dl/ios/<имя>.ipa` — файл (`application/octet-stream`, `Content-Disposition: attachment`, `Range`,
  `Cache-Control: public, max-age=86400`); `GET /dl/ios/latest.ipa` → `302` на новейший. Отдаются только полностью
  скачанные файлы.
- В `/sidestore.json` `downloadURL` версии = `{PUBLIC_URL}/dl/ios/<имя>.ipa`, если она уже в зеркале; старые, не
  зеркалированные версии сохраняют ссылку GitHub. То же для `downloadURL` в `GET /api/app/ios`.
