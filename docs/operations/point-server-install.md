# Основная касса на чистом компьютере: установка ядра точки (проект)

Решение владельца 02.12.2026: кассу ставит он сам, без удалённого доступа. Касса при первом
запуске проверяет интернет, принимает код из бэк-офиса, показывает точку и её кассы; основная
касса становится ядром точки (сервером), остальные подключаются к ней. План для владельца:
[Установка кассы через бэк-офис](https://claude.ai/artifact/A6s2YnpuC2jyos5piHjP4t).
Вторая и следующие кассы - уже выпущенная привязка по коду ([pos-pairing-by-code.md](pos-pairing-by-code.md)).
Замена работающей основной кассы с данными - флешка переноса ([point-server-move.md](point-server-move.md)).

Состояние: проект. Готов шаг базы: `infra/windows/point-server-install-db.mjs` строит базу точки
на текущей версии (роли, миграции 001-030, права служб) одним вызовом; CI
`point-server-install.yml` ставит её на чистый PostgreSQL 18 и проверяет инструментами лестницы
(права функций отчётов кассы и норм станций добавлять нечего, точные профили удалённых стопов,
доступа устройств, POS sync и копий). Сверка со снимком прав живой точки после 030 - файл
`tests/fixtures/point-acl-030.json`, когда снимок будет снят. Готово ядро на чистом Windows
(PostgreSQL и Edge, `install-point-server.ps1`) и облачная часть кода (ниже). Остальное ещё не написано.

## Почему не лестница

Сегодня сервер точки собран цепочкой: `install-native-foundation.ps1` (файлы рантайма
`edge-0186902`, Node 24.21.0, PostgreSQL 18.6-3, WinSW 2.12.0) → `install-native-services.ps1`
(initdb, роли, миграции 001-009, служба Edge) → по инструменту на каждую ступень схемы до 030
(`*-upgrade-db.mjs`, `update-runtime-head-0xx.ps1`) → отдельные установщики POS sync, синхронизации
меню, доступа устройств, туннеля доставки, шлюза LAN, копий и продления ключа. Канонический порядок -
[cutover-2026-11-19.md](cutover-2026-11-19.md), шаг 3. Ступени требуют исторических пакетов
рантайма, доказательств CI и решений оператора между шагами; для новой точки без данных они не
нужны.

## Целевое состояние (то же, что после лестницы)

| Часть  | Что ставится                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Файлы  | `C:\Program Files\PickChick` (рантайм edge текущей версии, Node, PostgreSQL, WinSW, шлюз LAN, обёртки туннелей), `C:\ProgramData\PickChick` (данные PostgreSQL, env служб, журналы, записи установки) с теми же защищёнными ACL                                                                                                                                                                                                                                                                                                                                                                 |
| База   | кластер UTF8/C, checksums, SCRAM, `127.0.0.1:55433`; роли `pickchick_edge_owner`, `pickchick_edge_runtime`, `pickchick_bootstrap`, `pickchick_fulfillment_sync`, `pickchick_fulfillment_worker`, `pickchick_device_access_sync`, `pickchick_pos_sync`, `pickchick_menu_sync`, `pickchick_edge_backup`; миграции 001-030 владельцем; права теми же функциями, что у инструментов лестницы (`edge-runtime-grants.mjs`, `fulfillment-worker-grants.mjs`, `pos-sync-worker-grants.mjs`, `pos-sales-grants.mjs`, `kds-grants.mjs`, `menu-sync-worker-grants.mjs`, `terminal-access-grants.mjs`, ...) |
| Службы | PickChickPostgres, Edge, KitchenLink, FulfillmentWorker, MenuSyncWorker, DeviceAccessWorker, PosSync, FulfillmentTunnel, SyncTunnel, KitchenLAN                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Задачи | `\PickChick\PickChickEdgeBackup`, `\PickChick\PickChickIdentityRotation`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Сеть   | правило `PickChickKitchenLAN`, сертификат шлюза на адрес кассы                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Записи | `foundation-state.json` и записи установщиков в том виде, который читают будущие инструменты обновления (иначе следующая ступень 031 откажет на свежей установке)                                                                                                                                                                                                                                                                                                                                                                                                                               |

Образец свежей базы на текущей версии с ролями и правами - `tests/integration/cutover-cross-lane.test.mjs`
(`loginRole`, вызовы функций прав).

## Облако

Готово в коде (миграция 087, по умолчанию выключено):

- Бэк-офис, управляющий точки: `POST /v1/admin/backoffice/branches/:branch/point-install-codes`
  `{request_id, reason}` выдаёт код вида `XXXXX-XXXXX` (10 знаков без 0/1/I/L/O, около 49 бит),
  30 минут, показывается один раз, хранится только SHA-256; `GET` - список кодов точки
  (ждёт, использован с именем компьютера, истёк), без самих кодов. Не больше 3 открытых кодов
  на точку и 5 новых за 10 минут на человека; повтор того же `request_id` не выдаёт код снова.
- Касса, без учётной записи: `POST /v1/point-install/inspect {code}` - точка, есть ли у неё
  сервер и её кассы; код остаётся открытым. Регистр и пробелы/дефис не важны.
- Основная касса: `POST /v1/point-install/claim {code, computer_name, tunnel_public_key}` -
  один раз создаёт активное устройство edge и его ключ (то же, что `pnpm device:setup`:
  30 дней, `authenticateDevice` его принимает, продление прежним механизмом), записывает в
  `device_audit` действие `point_install` и открытый ключ туннеля; ответ содержит
  `device_identity` (для `device-identity.json`) и параметры туннеля.
- Одна активная edge на точку: если сервер уже есть, ответ `409 POINT_HAS_SERVER`, код остаётся
  открытым; замена работающего сервера - флешка переноса. Ключ туннеля - один на сервер.
- Неверный код: `404 INVALID_CODE`; после 10 неверных за 10 минут с одного адреса или 300 во всём
  облаке - `429`. Тело ошибки никогда не содержит код.
- Включение: `BACKOFFICE_POINT_INSTALL_ENABLED=true` (нужен включённый бэк-офис), права
  `node infra/staging/point-install-grants.mjs <роль API> true` (запускать после
  `device-registry-grants.mjs`, `fulfillment-transport-grants.mjs` и `pos-sync-grants.mjs`), для выдачи сервера ещё `POINT_INSTALL_TUNNEL_HOST`, `_USER`,
  `_HOST_KEY` (ed25519) и `_PORT` (по умолчанию 22); без них коды выдаются и проверяются, а
  выдача сервера отвечает 503. Откат: флаг `false` и тот же скрипт с `false`.
- Кабинет: «Устройства точки» → «Установить основную кассу» (только управляющему и только когда
  сервер отвечает на список кодов), окно одной строкой объясняет разницу с «Добавить кассу»
  (вторая и следующие кассы), код показывается один раз и скрывается при уходе со страницы.
  Прокси бэк-офиса пропускает только GET/POST `.../point-install-codes`; публичные маршруты
  кассы через кабинет не идут. Story `backoffice-devices--point-code`, проверка
  `tests/backoffice/devices-browser.py`, модель `tests/backoffice/point-install-model.test.mjs`.
- Тест: `tests/integration/point-install.test.mjs` (настоящий PostgreSQL, ограниченная роль с
  правами скрипта, HTTP через контроллер).

Ещё не сделано:

- Туннель (код готов, на VPS не ставился): аккаунт `pickchick-edge-link` сегодня пускает один
  ключ из `authorized_keys`. `infra/staging/install-point-tunnel-keys.sh` (root, после
  `install-edge-tunnel-account.sh`) добавляет sshd `AuthorizedKeysCommand`
  `infra/staging/point-tunnel-keys.sh` от отдельной системной учётки: она с токеном из файла
  (читает только она) берёт у API `GET /internal/v1/point-install/tunnel-keys` открытые ключи
  серверов, выданных по коду и ещё активных, и выдаёт их с теми же ограничениями
  `restrict,port-forwarding,permitopen="127.0.0.1:13100",command="/usr/sbin/nologin"`. Любая
  ошибка - пустой ответ: остаётся только ключ из `authorized_keys`, как сейчас. В API нужен
  `POINT_INSTALL_TUNNEL_KEYS_TOKEN` (64 hex) при включённом флаге; переменные установки
  (`BACKOFFICE_POINT_INSTALL_ENABLED`, `POINT_INSTALL_TUNNEL_*`) добавляются в compose при выпуске.
  Это изменение VPS - только с согласия владельца.
- Для второй кассы облако само выпускает код 085 и отдаёт его кассе, второй код вводить не нужно.

## Мастер первого запуска на кассе (проект, начат)

На экране «Подключение кассы» PickChick POS (0.6.6, поток «Привязать кассу к точке по коду») поле
кода второй кассы не меняется: 32 hex, `lan-pairing.mjs`. Под ним кнопка «Это основная касса точки
(сервер)» открывает отдельный экран «Установка основной кассы» (`apps/pos/src/v2/install-view.js`):
10 знаков `XXXXX-XXXXX` из алфавита бэк-офиса, своя клавиатура, ссылка назад «Это вторая касса».
Формат проверяется точно после удаления пробелов и дефисов (`codeKind` в
`apps/pos-desktop/point-install.mjs`), ошибки LAN-поиска для 10-значного кода не показываются.
Свой мост `pickchickPosInstall` и канал `pickchick-pos:point-install-v1`; мост
`pickchickPosPairing` и его проверка не меняются. Канал отвечает только пока касса не привязана.

Экран установки: проверка интернета (`/v1/capabilities`), точка и её кассы по коду
(`/v1/point-install/inspect`, код остаётся открытым). Если у точки уже есть сервер - подсказка
получить код «Добавить кассу». Иначе «Сделать этот компьютер сервером точки»: main запускает
установщик сервера с правами администратора (UAC), он ставит ядро (`install-point-server.ps1`),
делает ключ туннеля, выдаёт код облаку (`claim`), пишет `device-identity.json`, ставит фоновые
службы; затем касса привязывается к своему серверу на 127.0.0.1 тем же форматом `config.json`
и `lan-key.json` (`pickchick-pos-lan-key-v1`), что и `lan-pairing.mjs`.

Шаг получения ключа сервера: `infra/windows/point-install-claim.mjs`, его запускает установщик
(администратор) установленным Node после ядра. Код приходит на стандартный ввод, публичная половина
ключа туннеля - из файла, сделанного на этом компьютере (`ssh-keygen` Windows). В закрытую папку
установщика пишутся новые файлы: `device-identity.json` (формат `DeviceIdentitySchema`, как его
читают службы), `tunnel.json` (хост, порт, учётная запись туннеля), `known_hosts` (закреплённый ключ
сервера облака), `fulfillment.json` (организация и `producer_id` для `fulfillment_config` сервера), `pos-sync.json`
(свой `producer_id` потока продаж кассы для `local_order_streams` сервера) и,
если в облаке включён доступ устройств, `desk.json`: обычный код «Добавить кассу» для «Касса 1» на
этом же компьютере, 10 минут. Облако в той же транзакции привязывает доставку заказов точки к новому
серверу (`fulfillment_transport_bindings`, как `provisionFulfillmentTransport`) и выдаёт код кассы
через `issueInstallDesk` (поток «Привязать кассу к точке по коду») от имени управляющего, выдавшего
код установки. Точка, у которой доставка уже привязана к прежнему серверу (даже выключенному),
переносится набором переноса, а не кодом. Так же облако привязывает поток продаж и кухни кассы
(`pos_order_sync_bindings`, как `provisionCloudPosSync`) с отдельным `producer_id`; точка, у которой
этот поток уже привязан к прежнему серверу, тоже получает `POINT_HAS_SERVER`. Касса на сервере привязывается обычным `pairDesk` после
первого обмена службы доступа устройств; если 10 минут истекли, код получают в бэк-офисе
(«Добавить кассу»). В вывод попадают только точка и устройство, ошибка - одно слово (`INVALID_CODE`,
`POINT_HAS_SERVER`, `RATE_LIMITED`, `OFFLINE`, `UNAVAILABLE`). Если ответ облака потерялся после
принятия кода, повтор невозможен: у точки уже есть сервер, менеджер отключает его в бэк-офисе и
выдаёт новый код. Тесты: `tests/operations/point-install-claim.test.mjs` (Linux и Windows в CI) и
сквозной прогон против настоящего API в `tests/integration/point-install.test.mjs`.

Готово: `point-install.mjs` (распознавание кода, проверка интернета, просмотр точки, тексты),
экран, мост и обработчик в main (проверка кода работает, установка пока отвечает «скоро будет
доступна»), тест `tests/pos-desktop/point-install.test.mjs`, шаг получения ключа сервера. Не
готово: пакет сервера для
скачивания (runtime, Node, PostgreSQL, WinSW с проверкой SHA-256 из ленты обновлений), запуск
установщика из main, фоновые службы, маршруты `/v1/point-install/*` в публичном шлюзе при выпуске.

## Фаза служб (проект, код готов, на Windows не проверялась)

`infra/windows/install-point-services.ps1` (администратор, после ядра той же версии) за один запуск:
папки служб с защищёнными ACL; ключ туннеля (`ssh-keygen` Windows, закрытая половина принадлежит
LocalService); выдача кода облаку (`point-install-claim.mjs`, код читается из файла, файл сразу
удаляется); все файлы служб (`point-services.mjs write`): два туннеля ssh на одном ключе
(`127.0.0.1:43100` и `127.0.0.1:43110` к закрытому API, закреплённый ключ хоста из ответа облака),
службы FulfillmentWorker (протокол 4), MenuSyncWorker (режим apply: у новой точки нечего беречь),
DeviceAccessWorker (включена) и PosSync, две защищённые копии `device-identity.json`; окружение
Edge и владельца переключается на устройство сервера (`EDGE_DEVICE_ID`, `EDGE_FULFILLMENT_ENABLED`,
`EDGE_DEVICE_ACCESS_ENABLED`, `EDGE_REMOTE_STOPS_ENABLED`), Edge перезапускается; поток продаж кассы
получает producer из облака (`point-streams-db.mjs pos`); службы стартуют по порядку, туннели должны
слушать только 127.0.0.1; после первого меню из бэк-офиса - кухня точки (`point-streams-db.mjs
fulfillment`: станции «Приготовление» и «Сборка и выдача», маршруты первого меню так же, как их вывела
бы синхронизация меню, `fulfillment_config` с producer облака, шесть станций KDS с выключенной
раскладкой); если меню не пришло за `-MenuWaitMinutes`, повтор позже с `-KitchenOnly`; продление
ключа сервера (`install-identity-rotation.ps1 -AutoRotate -IncludePosSync`). Перед кухней ставится
шлюз LAN (TLS 3443) в раскладке `install-kitchen-lan.ps1`: слушает все адреса сервера (`anyAddress`,
роутер может сменить адрес), `posPairing: true`, `clients: []` (нужен шлюз cf41c16c или новее),
конфиг проверяется `kitchen-lan-gateway.mjs --check` до запуска службы, правило брандмауэра TCP 3443
без привязки к адресу, только локальная подсеть и профили Private/Domain (сеть Public на этом
интерфейсе переводится в Private), проверка `kitchen-lan-check.mjs --loopback`, запись
`installation.json` формата `pickchick-kitchen-lan-v2` с `posPairing: on`, так что экраны кухни потом
добавляет обычный `update-kitchen-lan-clients.ps1`. Форматы файлов и XML те
же, что пишут установщики лестницы, проверки самих служб и разборщики лестницы их принимают
(`tests/operations/point-services.test.mjs`, `tests/integration/point-streams.test.mjs`).

Ещё не сделано в этой фазе: самопривязка кассы этого моноблока на 127.0.0.1 (`linkDesk`, делает
программа кассы после установки), `EDGE_DEVICE_CENTER_ENABLED` (значение как на действующей точке),
копии (`install-edge-backup.ps1`, нужен выбор диска), состав сотрудников точки (сегодня
`staff-roster-apply.mjs` оператором), включение раскладки KDS и режима продаж, Kaspi и Webkassa.

## Установщик

`install-point-server.ps1` (x64 Windows PowerShell 5.1, администратор), вызывается мастером
кассы. Скачивает пакет сервера текущей версии с сервера обновлений и проверяет SHA-256 по
подписанному манифесту; ставит Visual C++ x64 (подпись Microsoft) и клиент OpenSSH, если их нет;
раскладывает файлы, создаёт базу, роли, миграции и права одним Node-помощником, ставит службы,
задачи и правило, пишет записи, проверяет `/health/ready`. Повтор после сбоя продолжает с
записанного шага или откатывает до чистого компьютера. Все секреты рождаются на компьютере, в
вывод и журналы не попадают.

## Раскладка: та же, что у сервера после лестницы

Будущие инструменты обновления находят сервер по зашитым путям, поэтому свежая установка кладёт
файлы туда же, где их оставляет лестница:

- `C:\Program Files\PickChick\Edge\edge-0186902\` - имя каталога фундамента сохраняется: здесь
  `node\node.exe`, обёртка `PickChickEdge.exe` и `PickChickEdge.xml` (их ищут `update-runtime-head-0xx`,
  `install-kitchen-lan.ps1`, `install-native-device-access.ps1`). Приложения 0186902 нет.
- `C:\Program Files\PickChick\Edge\edge-<sha7 текущей версии>\app` - рантайм текущей версии; к нему
  привязаны все пять служб Node (Edge, FulfillmentWorker, MenuSyncWorker, DeviceAccessWorker,
  PosSync), как после последнего `update-runtime-head-0xx`.
- `C:\Program Files\PickChick\Postgres\18.6-3`, данные `C:\ProgramData\PickChick\Postgres\18\data`.
- `C:\ProgramData\PickChick\EdgeTools\edge-0186902\` - инструменты текущей версии и `private\`
  (`foundation-state.json` формата `pickchick-native-state-v1` с `complete=true`,
  `foundation-credentials.json`, `edge-owner.env`), `foundation-stage1.json`.
- Запись установки `C:\ProgramData\PickChick\EdgeTools\point-install-<sha7>\completed.json`
  (`schema`, `sourceCommit`, исходные XML служб `original-<i>.xml`) вместо цепочки записей ступеней.
  Правило для следующих инструментов обновления (031 и дальше): предшественником принимается либо
  `runtime-head-0xx-<sha7>`, либо `point-install-<sha7>` той же версии схемы.

## Проверка

Windows CI на чистой машине: установка с подставным облаком, затем те же проверки, что у
перенесённого сервера (службы, порты, права, `/health/ready`), и прогон следующего инструмента
обновления в режиме проверки, чтобы свежая установка была для него неотличима от лестницы.
