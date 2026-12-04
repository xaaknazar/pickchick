# Справочники кассы (этап 4 «Касса и зал»)

Решение владельца 04.12: первым шагом этапа «Касса и зал» делаем справочники кассы, которые
администратор меняет в бэк-офисе и которые сами приходят на кассу, как в iiko.

Контракт: `packages/contracts/src/register-settings.ts`. Доставка повторяет план станций
(cloud 070, edge 024): облако хранит неизменяемые версии, сервер точки забирает новую версию,
применяет или отклоняет её и отвечает квитанцией. Публикация в облаке никогда не выдаётся за
применённую на точке.

## Что входит в версию

- **Типы оплат**: восемь способов раздела 00 (наличные, Kaspi терминал, Kaspi вручную, ChocoFood,
  Яндекс, Glovo, питание персонала, маркетинг). Для каждого: включён, название на кассе, нужен ли
  фискальный чек (`manual_webkassa` / `not_required`), порядок. Новые виды оплат (Wolt, FreedomSR,
  «без выручки») будут отдельным изменением контракта.
- **Причины удаления и возврата**: шесть встроенных (их можно переименовать и скрыть, но не удалить)
  и свои. У каждой признак «со списанием»: возврат с такой причиной по заказу, который кухня уже
  начала, попадает в ночной акт списания на счёт 5.07 «Удаление блюд со списанием». «Без
  списания» не списывается. Отмена до начала готовки (void) не списывается никогда.
- **Внесения и изъятия**: свои типы с направлением (внесение / изъятие) и статьёй ДДС (текст).
  Начальные типы как в iiko: Внесение (in), Подотчёт (out), Инкассация (out), Аванс поставщику
  (out).

## Облако (cloud 092)

Сделано (ветка `agent/reg-cloud`): миграция `db/cloud/migrations/092_cloud_backoffice_register_settings.sql`,
модуль `packages/backoffice-core/src/register-settings.ts`, транспорт
`services/api/src/register-settings-controller.ts`, инструмент владельца
`infra/staging/register-settings-owner.mjs`, права `infra/staging/register-settings-grants.mjs`.

### Таблицы 092

- `bo_register_settings` — неизменяемые версии точки (триггер `commerce_immutable`): id, branch_id,
  organization_id, version (растёт, уникальна на точке), schema_version=1, payload (весь
  `RegisterSettingsSchema`; CHECK: settings_id/branch_id/version/schema_version совпадают с
  колонками, ровно 8 типов оплат, 1-50 причин, до 50 типов внесений), checksum (SHA-256
  канонического JSON, как у плана станций), actor_id, created_at.
- `bo_register_settings_deliveries` — выдача версии точке (первая и последняя, счётчик; только
  вперёд). Выдача не означает применение.
- `bo_register_settings_receipts` — квитанция точки, одна на версию (applied / rejected + причина
  `^[A-Z][A-Z_]{0,63}$`), неизменяемая.
- `bo_register_settings_edge_state` — что точка сообщила при последнем pull (активная версия).
  Только наблюдение; новая версия выделяется выше активной версии точки (точка из бэкапа).
- `cloud_pos_refunds.reason_code` (073): старый CHECK со списком шести кодов найден по
  определению (CHECK этой таблицы только на reason_code со встроенными кодами, ровно один) и
  заменён на `cloud_pos_refunds_reason_code_mask_check` (`^[a-z][a-z0-9_]{1,47}$`). Приём продаж
  (`pos-order-sync` sales-model) принимает ту же маску.

### Чтение для кабинета

`GET /v1/admin/backoffice/branches/{branchId}/ops/nomenclature?register=settings` (через кабинет —
`operations/branches/{branchId}/ops/nomenclature?register=settings`; другие ключи запроса —
`INVALID_REQUEST`). Читает любая роль (без finance.read). Раздел кабинета (чтение, команда,
`capabilities.register_settings`) есть при `BACKOFFICE_CALCULATOR_ENABLED=true` (семейство
представления номенклатуры, как склады мест приготовления) или
`BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED=true`; при обоих выключенных ответ прежний
(чтение — как у номенклатуры, команда — неизвестная, ключа нет). Без 092 или без прав чтения —
`409 NOT_READY`.

```json
{
  "version": 3,                     // null, пока версий нет
  "settings_id": "uuid",            // null вместе с version
  "published_at": "2026-12-04T…Z",  // null вместе с version
  "starter": false,                 // true: версий нет, payload = стартовый набор
  "payload": {
    "payment_types":   [{ "code", "name", "enabled", "fiscal_policy", "sort" }],   // всегда 8
    "removal_reasons": [{ "code", "name", "writeoff", "active", "sort" }],
    "cash_types":      [{ "code", "name", "direction", "account", "active", "sort" }]
  },
  "delivery": {
    "state": "none | published | delivered | applied | rejected",
    "reason": null,                 // код отказа точки при rejected
    "delivered_at": null,           // первая выдача новейшей версии точке
    "recorded_at": null,            // время квитанции по новейшей версии
    "applied_version": null         // новейшая версия, которую точка применила
  },
  "delivery_enabled": false,        // BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED
  "can_edit": true                  // право register.settings и права записи 092
}
```

`state` относится к новейшей версии: `none` — версий нет; `published` — версия есть, точка её ещё
не забирала (в том числе пока выключен флаг доставки); `delivered` — выдана, квитанции нет;
`applied` / `rejected` — ответ точки. `applied_version` остаётся прежним, если новую версию точка
отклонила.

Стартовый набор: 8 способов оплаты выключены (Наличные, Kaspi терминал, Kaspi вручную — чек
`manual_webkassa`; ChocoFood, Яндекс Еда, Glovo, Питание персонала, Маркетинг — `not_required`);
6 встроенных причин (Гость передумал, Неверный заказ, Качество блюда, Агрегатор отменил, Ошибка
кассира, Другое) «со списанием» и активны; типы внесений `deposit` Внесение (in), `imprest`
Подотчёт (out), `collection` Инкассация (out), `supplier_advance` Аванс поставщику (out), статья
`null`. Порядок `sort` = 0, 10, 20, …

### Команда `register_settings_publish`

`POST /v1/admin/backoffice/branches/{branchId}/commands` тем же конвертом:

```json
{ "request_id": "uuid", "reason": "3-500 символов",
  "command": { "type": "register_settings_publish",
               "payment_types": [...], "removal_reasons": [...], "cash_types": [...] } }
```

- Право `register.settings` (управляющий; в `permissions[]` при `BACKOFFICE_ROLES_ENABLED`, пока у
  роли API есть права записи 092). Команда есть при тех же флагах, что и раздел; без 092 или
  прав `write` — `409 NOT_READY`.
- Сервер заполняет `schema_version`, `settings_id`, `branch_id`, `version`, `published_at`,
  `checksum`; проверяет набор контрактом; сортирует списки по `sort`, затем `code`.
- Ответ: `{ "version": 1, "settings_id": "uuid", "changed": true }`. Тот же набор, что в новейшей
  версии (если точка её не отклонила и не потеряла) — `changed: false`, версия не создаётся.
- Отказы (`400 INVALID_REQUEST`, `error.code` и `error.path`):
  `REGISTER_SETTINGS_INVALID` (путь первого неверного поля, например `payment_types.2.name`, или
  список при повторе кода / не 8 способах), `REGISTER_REASON_BUILTIN_MISSING`
  (`removal_reasons`), `REGISTER_NO_ACTIVE_REASON` (`removal_reasons`); без права —
  `403 FORBIDDEN` (`ROLE_FORBIDDEN` у назначенной роли).
- Журнал: действие `register_settings_publish`, «до» — `{version, payment_types, removal_reasons,
cash_types}` прежней версии или `null`, «после» — ответ команды, сущность — settings_id.
- `GET branches/{id}` — `capabilities.register_settings: true` при флаге раздела, пока 092
  читается ролью API.

### Транспорт точки

`POST /internal/v1/edge/register-settings/pull` (`RegisterSettingsPullRequestSchema`
`{active: {settings_id, version} | null}` → `{delivery: {settings, checksum} | null}`) и
`POST /internal/v1/edge/register-settings/receipt` (`RegisterSettingsReceiptSchema` →
`{settings_id, recorded: true}`). Заголовки устройства как у планов станций (`Authorization:
Bearer <token>`, `X-Device-Id`), только через туннель; публичный шлюз их не ведёт. 404, пока не
включены `BACKOFFICE_ENABLED` и `BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED`; с включённым
флагом API не поднимается без 092 и прав `write`. Pull выдаёт только новейшую версию без
квитанции; квитанция сверяет версию и контрольную сумму, повтор — тот же ответ, другой вердикт — 409.

### Ночной акт

`realization.ts` (и авто-акт `dish_removal` в `store-sales-acts.ts`): заказ, отменённый после
начала готовки, списывается, только если хотя бы одна его причина void/возврата отмечена «со
списанием» в новейшей версии, которую точка ПРИМЕНИЛА. Без применённой версии, без строки
причины (заказ приложения, void без строки) или с причиной, которой нет в версии, — списывается,
как раньше. Отмена до начала готовки не списывается никогда.

### Выпуск

1. Владелец: `node infra/staging/register-settings-owner.mjs inspect-092`, затем `deploy-092`
   (ledger побайтно, 073 применена, до 092 нет других ожидающих кроме 078/083; права после
   деплоя — `off`).
2. `node infra/staging/register-settings-owner.mjs grants on` (кабинет читает, ночной акт видит
   версии) или сразу `grants write` (публикация и транспорт).
3. Выкатить API с этой веткой (флаг доставки выключен). При включённом калькуляторе в кабинете
   появляется раздел; версии ждут точку в состоянии `published`.
4. После сервера точки 031 и кассы: `BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED=true` (нужны
   права `write`; переменную нужно добавить в `environment` сервиса api установленного compose,
   как флаги калькулятора), опубликовать версию, проверить квитанцию (`delivery.state =
applied`).
5. Откат: флаг `false` (маршруты 404), `grants off`; таблицы 092 остаются, CHECK 073 остаётся
   расширенным.

## Сервер точки (edge 031) и касса

- `register_settings_snapshots`, `register_settings_active` (одна строка на точку),
  квитанции. Применение в одной транзакции: для каждого способа оплаты, у которого меняется
  `enabled` или `fiscal_policy`, сначала строка аудита `pos_sales_setting_changes` (actor
  `operator`, причина «Бэк-офис: справочники кассы vN»), затем `pos_payment_methods`. Если включён
  режим продаж `pos_sale`, а версия не оставляет ни одного включённого способа, версия
  отклоняется `NO_ENABLED_PAYMENT`.
- `pos_refunds.reason_code` принимает маску; касса может прислать только причину, активную в
  применённой версии (встроенные, пока версии нет).
- `local_cash_movements.type_code` (необязательный). Тип должен быть активным и совпадать по
  направлению.
- `GET pos/config` отдаёт `register_settings` (`PosRegisterSettingsSchema`) или `null`.
- Касса показывает названия и порядок оплат, список причин и выбор типа внесения/изъятия из
  версии; без версии работает как раньше.

## Порядок выпуска

1. Облако: 092, права, API и кабинет. Флаг доставки выключен.
2. Сервер точки и касса: проверка на тестовом моноблоке через RC, затем точка.
3. Включить флаг доставки, опубликовать первую версию из бэк-офиса, проверить квитанцию.

## Кабинет: раздел «Справочники кассы»

- Пункт меню «Справочники кассы» стоит сразу после «Касса» (без «Касса» - после «Заказы»), только
  пока `GET branches/:id` сообщает `capabilities.register_settings`. Ссылка `#register`.
- Чтение: `GET .../ops/nomenclature?register=settings` (другой ключ рядом не пропускают ни кабинет,
  ни прокси оператора `apps/backoffice/server.mjs`). Ответ: `version`, `settings_id`,
  `published_at`, `starter`, `payload` (`payment_types`, `removal_reasons`, `cash_types`),
  `delivery` (`state` none/published/delivered/applied/rejected, `reason`, `delivered_at`,
  `recorded_at`, `applied_version`), `can_edit`.
- Три вкладки: «Типы оплат» (включён, название на кассе, фискальный чек нужен/не нужен, порядок),
  «Причины удаления» (название, «Со списанием», «Показывать на кассе», порядок, своя причина) и
  «Внесения и изъятия» (название, внесение/изъятие, статья ДДС, действует, порядок, свой тип).
  Встроенные шесть причин только переименовываются и скрываются. Свою причину или тип можно
  удалить, пока их нет в отправленной версии, потом - только скрыть.
- Код новой строки делается из названия транслитерацией (`Пролил гость` -> `prolil_gost`,
  `^[a-z][a-z0-9_]{1,47}$`, при совпадении `_2`, `_3`), после отправки не меняется.
- Одна кнопка «Сохранить и отправить на кассу» - команда `register_settings_publish` со всем
  набором, порядок как `sort` 0, 1, 2…; право `register.settings`. Кнопка недоступна без
  изменений (стартовый набор можно отправить как есть), при ошибках проверки и без `can_edit`
  (тогда раздел только для просмотра). Проверки в кабинете повторяют контракт: названия 1-60
  знаков, статья ДДС до 100, хотя бы одна показанная причина, уникальные коды, не больше 50
  строк; одинаковые названия в одном списке тоже не пропускаются. Если не включена ни одна
  оплата - только предупреждение.
- Строка состояния: «Ещё не отправлялось на кассу: ниже стартовый набор, как в iiko.», «Версия N:
  отправлена - ждём сервер точки», «получена точкой в ЧЧ:ММ», «применена на кассе в ЧЧ:ММ»,
  «точка отклонила: …» (NO_ENABLED_PAYMENT, VERSION_NOT_NEWER, SCHEMA_UNSUPPORTED, INVALID_SETTINGS
  словами). Состояние перечитывается раз в 30 секунд, пока раздел открыт, и по «Обновить».
- Код: `apps/backoffice/src/register-settings-model.ts`, `register-settings.ts`; проверки
  `tests/backoffice/register-settings-ui.test.mjs`, `register-settings-browser.test.mjs`
  (Chromium 1440 и 390 px, скриншоты в `.local/backoffice-register-settings/`).
