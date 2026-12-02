# Сборка iOS-приложения

Приложение — оболочка Capacitor 8 (SPM), которая грузит `https://vmeste.20tps.bond`. Собирается в GitHub Actions
(`.github/workflows/ios.yml`, раннер `macos-26`) как **неподписанный** `.ipa`; подписывает SideStore на телефоне.

- **Тестовая сборка:** GitHub → Actions → «iOS build» → Run workflow (можно указать `version`, по умолчанию `0.0.0`).
  Готовый `.ipa` — в Artifacts запуска, хранится 7 дней.
- **Релиз:** `git tag vX.Y.Z && git push --tags`. Workflow создаст GitHub Release (не черновик) с `.ipa`.
- **Имя файла — контракт:** `Vmeste-X.Y.Z-B.ipa`, где `X.Y.Z` — версия из тега (`CFBundleShortVersionString`),
  `B` — номер запуска CI (`CFBundleVersion`). Сервер разбирает имя по этому шаблону при сборке `/sidestore.json`.
- **Версии** подставляются из CI в `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION`; шаг проверки падает при расхождении.
- **Локально:** `npm ci && npx cap sync ios` (на Linux Xcode-шаги не выполнить, собирает только CI).

Ограничения:
- Бесплатный Apple ID: подпись живёт 7 дней, SideStore переподписывает в фоне (нужен LocalDevVPN).
- Не более 3 приложений на устройство (SideStore + «Вместе»), 10 App ID в неделю.
- Нет push (APNs), App Store/TestFlight и Universal Links — уведомления идут через Telegram.
- Веб-часть обновляется сама с сервера; переустановка нужна только при смене нативной части.
