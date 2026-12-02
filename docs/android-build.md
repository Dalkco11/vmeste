# Сборка Android-приложения

Оболочка Capacitor 8 (`android/`), грузит `https://vmeste.20tps.bond`; ставится подписанным APK с нашего сервера (без Play Store, без push).
Собирается в GitHub Actions (`.github/workflows/android.yml`, `ubuntu-latest`, JDK 21): `Vmeste-X.Y.Z-B.apk` (X.Y.Z — версия из тега, B — номер запуска CI = `versionCode`).

- **Тест:** Actions → «Android build» → Run workflow (`version`, по умолчанию `0.0.0`); APK в Artifacts, 7 дней.
- **Релиз:** `git tag vX.Y.Z && git push --tags` — APK прикрепляется к тому же GitHub Release, что и `.ipa`.
- **Секреты репозитория:** `ANDROID_KEYSTORE_B64` (base64 PKCS12), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (пароль ключа = пароль хранилища).
  Ключ создать один раз и беречь: сменится ключ — обновление поверх не встанет.
  `keytool -genkeypair -storetype PKCS12 -keystore release.p12 -alias vmeste -keyalg RSA -keysize 2048 -validity 36500`, затем `base64 -w0 release.p12`.
- Без этих секретов CI падает (APK без подписи не отдаём). Локально: `npm ci && npx cap sync android` (без JDK/SDK собрать нельзя).
- Gradle: `-PappVersionName=X.Y.Z -PappVersionCode=N` (по умолчанию 1.0.0 / 1); подпись из env `ANDROID_KEYSTORE_PATH/PASSWORD`, `ANDROID_KEY_ALIAS`.

## Для веб-клиента
- Ссылки `vmeste://r/<код>`: `App.addListener('appUrlOpen')` (тёплый старт) и `App.getLaunchUrl()` (холодный), как на iOS.
- Авто-PiP: `window.Capacitor.Plugins.Pip.setAutoEnter({ enabled: playing, aspectRatio: w / h })` — `enabled: true` пока видео играет;
  при уходе из приложения (Home/жест) окно уходит в картинку-в-картинке, WebView не ставится на паузу. Соотношение ограничено 1:2.39…2.39:1.
- PiP, остальное: `Pip.enter({aspectRatio?})` — войти в PiP сразу (кнопка); `Pip.isActive()` → `{active}`;
  событие `Pip.addListener('pipChange', ({active, stopped}) => …)`: `active=true` при входе; при выходе `active=false`, а `stopped=true`,
  если окно PiP закрыли крестиком (активность остановлена, WebView продолжает играть звук — JS должен поставить видео на паузу, нативно ничего не делается).
  На API 31+ вход делает только `setAutoEnterEnabled` (вручную — лишь на API < 31); перед файловым диалогом/AppLauncher JS выключает auto-enter.
- Обновление APK: `window.Capacitor.Plugins.AppLauncher.openUrl({ url })` — отдаёт ссылку на APK системному браузеру.
- Полноэкранное видео (HTML5 fullscreen) и воспроизведение без касания работают в `MainActivity`; камера/микрофон не запрашиваются.
- Скачивание: любой download WebView (`location.href='/dl/android/x.apk'`) уходит системе (ACTION_VIEW).
- CI до сборки проверяет keystore (`keytool -list`) и что `build` в `/api/app/android` меньше номера запуска (защита от даунгрейда).
- Release-шаг вынесен в отдельный job с `concurrency: release-<тег>` (общий для iOS и Android).
- **Откат** = выпустить новую версию с бо́льшим тегом; удаление релиза не откатывает уже скачанное зеркало.
