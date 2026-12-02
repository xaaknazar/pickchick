# Касса по коду из бэк-офиса: установка на сервер точки

Решение владельца 02.12.2026: касса на своём моноблоке подключается к точке одноразовым кодом из
бэк-офиса ([ADR-0020](../architecture/adr/0020-pos-pairing-by-code.md)). Этот документ - порядок
выпуска для оператора: облако, схема 030 и рантайм сервера точки, шлюз LAN, касса 0.6.6. На
рабочей точке он ещё не выполнялся.

## Что это

- В бэк-офисе «Устройства» управляющий создаёт код для кассы (режим реестра `pos`). Код приходит
  на сервер точки через тот же канал устройств, что и коды кухонных экранов.
- Касса 0.6.6 на моноблоке точки находит сервер в своей сети и вводит код. Шлюз LAN пускает
  незнакомый моноблок только на два маршрута привязки (`POST /edge/v1/terminals/pos/proof`,
  `POST /edge/v1/terminals/pos/pair`). Сначала edge доказывает кассе, что знает её код (HMAC от
  хеша кода, сертификата шлюза и случайного числа кассы), и только после этого касса доверяет
  сертификату шлюза. Затем касса отправляет код и SHA-256 своего собственного LAN-ключа.
- Edge создаёт для кассы обычный терминал (`device_access_managed=false`): вход по PIN, продажи,
  смены и печать работают как у кассы, подключённой `install-pos-client.ps1`. В реестре хранится
  только SHA-256 ключа кассы (строка с режимом `pos`).
- Шлюз узнаёт кассу по её ключу с любого адреса подсети: ключа нет в `clients.json`, шлюз сверяет
  его со списком edge `GET /edge/v1/terminals/pos/lan-keys` (только loopback). Резерв DHCP и
  запись в `clients.json` для такой кассы не нужны.
- Ничего не включается само: без `-PosPairing On` шлюз маршруты привязки не открывает, без кода из
  бэк-офиса edge ни одну кассу не привяжет.

Касса на самом сервере ходит на `127.0.0.1` и этого пути не использует. Подключение через
`install-pos-client.ps1` остаётся запасным путём ([LAN-клиенты точки](lan-clients.md), шаг 4б).
Касса, подключённая кодом, хранит в `config.json` `lanKey: true` и ключ в `lan-key.json` профиля;
скрипт этого выпуска на такой кассе `lanKey` не трогает и проверяет профиль `pos` её ключом.
Прежний `install-pos-client.ps1` на ней останавливается (`unexpected key lanKey`): брать скрипт
этого выпуска.

## Что входит в выпуск

| Часть         | Что меняется                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Облако        | миграция `085_cloud_pos_pairing.sql` (реестр устройств принимает режим `pos`), API и бэк-офис «Добавить кассу»; обмен устройствами принимает поле `capabilities`                      |
| База точки    | миграция `030_edge_pos_pairing.sql`: CHECK режима `terminal_access_registry` допускает `pos`. Новых таблиц, функций и прав нет. Инструмент `infra/windows/pos-pairing-upgrade-db.mjs` |
| Рантайм точки | маршруты `terminals/pos/proof`, `pos/pair`, `pos/lan-keys`; обмен устройствами сообщает облаку `capabilities: ["pos"]`. Оператор `infra/windows/update-runtime-head-030.ps1`          |
| Копии базы    | `install-edge-backup.ps1` этого выпуска знает `schema030` (`edge-backup-lib.mjs`, журнал `native-edge-backup-ledger.json` 001-030)                                                    |
| Шлюз LAN      | `kitchen-lan-gateway.mjs`, `lan-route-profiles.mjs` (`posPairing`, профиль `pairing`, ключи касс с edge); `update-kitchen-lan-clients.ps1 -PosPairing On\|Off`                        |
| Касса         | PickChick POS 0.6.6 (подключение по коду); запасной `install-pos-client.ps1` оставляет `lanKey` кассы, подключённой кодом                                                             |

## Порядок выпуска

Строго по порядку. Каждый шаг проверяется до следующего.

### 1. Облако первым

Новый рантайм точки отправляет в обмен устройствами поле `capabilities`. Облако до этого выпуска
проверяет обмен строгой схемой и отклоняет неизвестные поля: после нового рантайма на точке со
старым облаком перестанут проходить коды и отзывы кухонных экранов. Поэтому сначала облако:

1. Резервная копия облачной базы (`cloud-<время>.dump.age`), записать SHA-256.
2. Из образа API этого выпуска, как владелец базы (`CLOUD_DATABASE_URL` пользователя
   `pickchick_owner`), одной транзакцией:
   `node infra/staging/pos-pairing-owner.mjs inspect-085`, затем `deploy-085`. Инструмент
   сверяет журнал миграций байт в байт и ставит только `085_cloud_pos_pairing.sql` (режим `pos` в
   CHECK реестра устройств и таблица `device_access_edge_capabilities`); ожидающей допускается
   только 078 (заставка приложения, вне порядка с 02.12). Затем он даёт роли API права на новую
   таблицу (`pos-pairing-grants.mjs`), если для неё включён доступ устройств: новый обмен
   устройствами пишет в эту таблицу при каждом обращении точки, и без прав он будет падать.
   Только после этого новый API и бэк-офис обычным порядком выпуска облака.
3. Проверка: обмен устройствами с прежним рантаймом точки продолжается (поле `capabilities`
   необязательное); в «Устройства» точки кухонные экраны и табло видны как раньше. Код кассы
   пока не создавать: прежний рантайм точки не сообщает `capabilities`, и облако не отправляет
   ему команду с режимом `pos`.

### 2. Сервер точки: копия, схема 030, рантайм

Все команды на сервере точки, в PowerShell администратора (x64 Windows PowerShell 5.1), из папки
`infra\windows` распакованного набора точного коммита кандидата: операторы читают рядом с собой
закреплённые по SHA-256 помощники и журнал. Архив рантайма собирает
`scripts/build-windows-edge-runtime.py`; в нём есть `infra/windows/pos-pairing-upgrade-db.mjs` и
`infra/windows/native-edge-backup-ledger.json`. Пароли, identity и токены в чат не попадают.

Предусловие: на точке рантайм схемы 029, поставленный `update-runtime-head-029.ps1` или
`update-runtime-app-029.ps1` (каталог `EdgeTools\runtime-head-029-<7 знаков>` или
`runtime-app-029-<7 знаков>` с `completed.json`), установлен `PickChickPosSync`.

1. **Копия первой.** Инструмент копий этого выпуска (он знает 001-030):
   `.\install-edge-backup.ps1 -Mode Install -BranchId <uuid точки> -Destination '<место копий>' -AllowSameDisk`
   (`-AllowSameDisk` - решение владельца 14.11, как раньше). Дождаться свежей проверенной копии
   `schema029` (`-Mode Inspect`: `health.state = ok`, `health.schema = schema029`).
2. Отключить задачу копий на время окна и остановить: `PickChickPosSync`,
   `PickChickFulfillmentWorker`, `PickChickMenuSyncWorker`, `PickChickDeviceAccessWorker`,
   `PickChickKitchenLink`, `PickChickKitchenLAN`, `PickChickEdge`, затем `PickChickSyncTunnel`.
   `PickChickPostgres` и `PickChickFulfillmentTunnel` продолжают работать. С этого момента кассы
   на моноблоках и кухня не работают: окно - вне часов работы точки.
3. **Схема 030.** Тем же `node.exe`, что у службы сервера точки, с файлом окружения владельца базы
   (файл не открывать и не печатать). `<toolsRoot>` - папка с `package.json` модуля `pg` (на
   тестовой кассе `C:\ProgramData\PickChick\EdgeTools\edge-0186902`), `<appRoot>` - распакованный
   рантайм кандидата:

   ```powershell
   & '<node.exe службы>' --env-file='<owner.env>' '<appRoot>\infra\windows\pos-pairing-upgrade-db.mjs' inspect '<toolsRoot>' '<appRoot>' <uuid точки>
   & '<node.exe службы>' --env-file='<owner.env>' '<appRoot>\infra\windows\pos-pairing-upgrade-db.mjs' apply '<toolsRoot>' '<appRoot>' <uuid точки>
   ```

   `inspect` ничего не меняет: `"migrations":29,"applied":false,"alreadyInstalled":false`.
   `apply` - одна транзакция: точные байты 030 (SHA-256 `fa68919a…`) и строка журнала; инструмент
   доказывает, что число строк каждой таблицы и права всех отношений не изменились и CHECK
   допускает ровно `prep`, `assembly`, `display`, `pos`. Ответ `"migrations":30,"applied":true`.
   Отказы ничего не меняют: «Edge services must be stopped» (остановить шаг 2 полностью),
   «Expected unchanged schema029 and only reviewed migration030» (на точке не та схема - не
   продолжать), «Migration030 is already applied; nothing changed» (повтор).

4. Повторный `install-edge-backup.ps1 -Mode Install …` с теми же параметрами: он делает копию и
   ждёт результат, `health.schema = schema030`. Затем снова отключить задачу до конца окна.
5. **Рантайм.** Оператор, сначала без `-Apply` (`VERIFIED: …`), затем с `-Apply` (`READY: …`):

   ```powershell
   .\update-runtime-head-030.ps1 -SourceCommit <sha кандидата> -RuntimeArchive <архив> `
     -RuntimeSha256 <sha256 архива> -CiProof <CI кандидата> -BranchId <uuid точки> `
     -PredecessorCommit <sha установленного рантайма 029> -AllowSameDiskBackup
   ```

   Он проверяет: архив (ровно 30 миграций подряд, 001-029 по байтам равны установленным, журнал
   равен первым 30 строкам закреплённого `native-edge-backup-ledger.json`: 029 - `edf0f0cb…`,
   030 - `fa68919a…`), CI точного коммита, предшественника схемы 029, базу ровно 001-030, кластер
   и точку, XML пяти служб (как у `update-runtime-app-029.ps1`), остановленные службы, свежую
   копию `schema030`, закрепления помощников. Сам запускает `PickChickEdge`,
   `PickChickKitchenLink`, три воркера и последним `PickChickPosSync`. Для предшественника,
   чей запуск `app-029` не записал `completed.json`, - `-AcceptInterruptedPredecessor`, как в
   [app-runtime-029.md](stage2-windows-1030/app-runtime-029.md).

6. Проверка рантайма: `http://127.0.0.1:<порт edge>/health/ready` готов;
   `GET http://127.0.0.1:<порт edge>/edge/v1/terminals/pos/lan-keys` - 200 и `{"keys":[]}`
   (маршрут есть, привязанных касс нет); касса на самом сервере входит по PIN; в «Устройства»
   кухонные экраны и табло на связи (обмен устройствами проходит с новым облаком).

### 3. Шлюз LAN: файлы и `-PosPairing On`

Файлы `kitchen-lan-gateway.mjs`, `lan-route-profiles.mjs`, `kitchen-lan-check.mjs` и
`update-kitchen-lan-clients.ps1` из того же коммита; SHA-256 всех файлов шлюза - из manifest
пакета LAN ([cutover-2026-11-19.md](cutover-2026-11-19.md), раздел 2.3, таблица файлов). `clients.json` - тот же, что на точке сейчас (кухонные экраны, табло, кассы по адресу).

```powershell
.\update-kitchen-lan-clients.ps1 -ClientsFile .\clients.json -GatewaySha256 <хеш> -ProfilesSha256 <хеш> -CheckSha256 <хеш> -PosPairing On
```

Скрипт до остановки службы проверяет новый конфиг новым шлюзом (`--check`), затем ставит файлы,
пишет `anyAddress: true` и `posPairing: true`, правило firewall `PickChickKitchenLAN` -
`LocalAddress Any`, `RemoteAddress LocalSubnet`, запускает службу и проверяет закреплённый TLS
через `127.0.0.1`. Любая ошибка после остановки возвращает прежние конфиг, код и firewall.
Ожидаемый вывод: `LAN_CLIENTS_UPDATED format=clients … anyAddress=true posPairing=on …`.

Проверка: кухня и табло работают как раньше (вход, заказ с кассы проходит кухню); с ноутбука в
сети точки без ключа `https://<адрес сервера>:3443/edge/v1/session` - 404 от шлюза. Затем
включить задачу копий.

### 4. Касса 0.6.6 и код

1. На моноблоке кассы установить PickChick POS 0.6.6 (установщик или самообновление).
2. В бэк-офисе «Устройства» точки - «Добавить кассу», ввести код на кассе. Код одноразовый и
   ограничен по времени; неверные попытки считаются общим счётчиком точки.
3. Проверка: касса подключена под именем из бэк-офиса, кассир входит по PIN, `GET pos/config` проходит
   (в `pos-sales-setup.mjs status` у кассы видна сборка `pos-desktop-0.6.6`), продажа и печать -
   как у кассы по адресу. `GET /edge/v1/terminals/pos/lan-keys` на сервере - один хеш.
4. Когда все кассы подключены, привязку можно закрыть: тот же запуск с `-PosPairing Off`
   (`posPairing=off` в выводе). Привязанные кассы продолжают работать с любого адреса подсети.

## Откат

| Что                        | Как                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Шаг 2.3 отказал            | ничего не изменено: запустить службы шага 2, включить задачу копий                                                                                                                                                                                                                                                                                                                                     |
| Шаг 2.5 отказал до запуска | привязки XML прежние, службы остановлены. База уже 030, а прежний рантайм режим `pos` не пишет и на 030 работает: запустить службы шага 2, включить копии. Повторить шаг 2.5 с исправленным кандидатом (повтор того же коммита запрещён, каталог `runtime-head-030-<7 знаков>` сохранить)                                                                                                              |
| Рантайм после запуска      | прежние бинарники автоматически не возвращаются, разбираться вперёд. Аварийно: остановить службы шага 2, вернуть XML из `EdgeTools\runtime-head-030-<7 знаков>\original-<i>.xml`, запустить. Касса, привязанная кодом, на прежнем рантайме не войдёт (её строка реестра не даёт ключа экрана): её подключают `install-pos-client.ps1` (шаг 4б в [lan-clients.md](lan-clients.md)) или ждут исправления |
| База                       | 030 только расширяет CHECK, прежний рантайм на ней работает. Возврат к 029 - восстановление копии `schema029` шага 2.1 по [edge-backup.md](../../infra/windows/edge-backup.md); все изменения после копии теряются, поэтому только если иначе нельзя                                                                                                                                                   |
| Шлюз: закрыть привязку     | `update-kitchen-lan-clients.ps1 … -PosPairing Off`                                                                                                                                                                                                                                                                                                                                                     |
| Шлюз: полностью прежний    | файлы из `private\backup-<UTC>` при остановленной службе ([LAN-клиенты точки](lan-clients.md), «Откат»). Прежний шлюз не знает ключей касс с edge: кассы, привязанные кодом, не пройдут                                                                                                                                                                                                                |
| Касса                      | вместо кода - `install-pos-client.ps1` (шаг 4б в [lan-clients.md](lan-clients.md)); касса 0.6.6 работает и так                                                                                                                                                                                                                                                                                         |
| Облако                     | 085 только расширяет CHECK. Возврат API к версии без `capabilities` - только после отката рантайма точки, иначе облако отклоняет обмен устройствами нового рантайма                                                                                                                                                                                                                                    |

## Сообщения

| Сообщение                                                                    | Что значит                                                  | Что делать                                                                                               |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `POS pairing migration stopped: Edge services must be stopped`               | к базе подключены службы                                    | остановить все службы шага 2.2                                                                           |
| `… Expected unchanged schema029 and only reviewed migration030`              | журнал базы не 001-029 или 030 не та                        | не продолжать, разобрать состояние                                                                       |
| `… Expected the reviewed migration030 and its ledger`                        | в `<appRoot>` другой файл 030 или журнал                    | взять архив точного коммита                                                                              |
| `Fresh encrypted schema030 backup not confirmed.`                            | нет свежей копии после 030                                  | шаг 2.4                                                                                                  |
| `Exactly one completed schema029 runtime state of the predecessor required.` | не тот `-PredecessorCommit`                                 | исходник установленного рантайма 029                                                                     |
| `LAN_POS_PAIRING_RECORD`                                                     | `posPairing` конфига шлюза и `installation.json` расходятся | ничего не изменено; разобрать, кто менял конфиг                                                          |
| `LAN_POS_PAIRING_LEGACY`                                                     | `-Legacy` вместе с привязкой                                | сначала `-PosPairing Off`, или без `-Legacy`                                                             |
| `The new gateway rejected the new config; nothing was changed.`              | файлы шлюза без `posPairing` (старее 5a252dd0)              | файлы и хеши из поставки этого выпуска                                                                   |
| `GET …/terminals/pos/lan-keys` даёт 404                                      | на сервере точки выключен доступ устройств                  | кассу по коду не подключить; включить доступ устройств ([device-access.md](device-access.md)) или шаг 4б |

## Что проверено и что нет

Проверено в контейнере разработки (Linux, Node 22, PostgreSQL 16):

- `pos-pairing-upgrade-db.mjs` на настоящей базе 029 (`tests/integration/pos-pairing-upgrade.test.mjs`):
  `inspect` ничего не меняет, `apply` один раз, отказы (точка, чужой файл 030, журнал без 029,
  повтор); цепочка 025-030 на заполненной базе (`tests/integration/windows-cutover-upgrade.test.mjs`);
- копии: `schema030` по точным байтам 030 (`tests/unit/edge-backup.test.mjs`,
  `tests/unit/native-service-backup.test.mjs`), права функций отчётов принимают 030
  (`tests/unit/windows-cashier-report-function-grants.test.mjs`, интеграционный тест);
- шлюз с `posPairing`: незнакомый моноблок видит только маршруты привязки, ключ кассы с edge
  открывает профиль `pos` (`tests/operations/kitchen-lan.test.mjs`).

Только в Windows CI (PowerShell 5.1, `windows-pos.yml`) и в CI с PowerShell
(`PICKCHICK_TEST_PWSH`): функции отказов `update-runtime-head-030.ps1`
(`tests/operations/test_windows_head_030_runtime_release.py`) и функции `-PosPairing`
(`tests/operations/kitchen-lan-clients.test.ps1`). На сервере точки, с настоящими службами,
firewall и кассой 0.6.6, порядок ещё не выполнялся; этот документ не заявляет его успех.
