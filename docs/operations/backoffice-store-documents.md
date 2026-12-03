# Склад как в iiko: склады и складские документы

Этап 3 плана «iiko → бэк-офис» (владелец 02.12.2026: «точно так же нужно повторить»;
карта разделов https://claude.ai/artifact/Xo8XMi2YD3u1RJeHPfjoiT, раздел «Этап 3»).
Склад ведётся на номенклатуре iiko (cloud 084) по складам iiko точки. Старый склад на
ингредиентах бэк-офиса (017/074/075) не трогается и работает, пока этот не заменит его.

## Как в iiko у владельца (просмотр 30.11 и 02.12, только чтение)

- Склады точки АБАЙ ПЛАЗА: «Склад Кухня» (основной склад точки), «Склад Бар»,
  «Склад Расходный материал Абай Плаза», «Склад Инвентарь». Идентификаторы складов = iiko.
- Документы, которыми точка пользуется: приходная накладная (поставщик, номер входящего
  документа, строки с ценой), расходная накладная (продажа юрлицу), акт списания (счёт
  списания: 6.06 питание персонала, 6.03 представительские, 5.07 удаление блюд со
  списанием, «Истек срок хранения (порча)», «Брак», «Проработка блюд», «Маркетинг»),
  внутреннее перемещение (склад → склад), акт переработки (товар → другой товар с
  переносом себестоимости), инвентаризация (фактический остаток, излишек и недостача),
  акт реализации (автоматически каждую ночь по продажам дня и техкартам).
- Документ: дата и время, номер (сам, по виду документа), статус «Не проведён» /
  «Проведён» / «Удалён». Проведённый можно править и распровести; правка задним числом
  перепроводит всё, что позже. Дата в прошлом требует отдельного права.
- Остатки по складу на любую дату и время; минус допускается.
- Себестоимость списания = средняя по складу на момент документа.

## Данные (cloud 090)

- `bo_stores`: склады точки (`id` = iiko, `branch_id`, `name`, `is_default`, `deleted`).
- `bo_store_documents`: шапка (`document_type`, `number`, `date_at`, `status`,
  `store_id`, `store_to_id`, `counteragent`, `account`, `comment`, `revision`, `source`,
  `source_day`).
- `bo_store_document_lines`: строки (`item_id` номенклатуры 084, `amount` numeric(20,9)
  в основной единице, `sum_minor` для прихода и расхода по цене, `actual_amount` для
  инвентаризации, `direction` in/out для переработки).
- `bo_store_document_numbers`: последний номер по виду документа и точке.

Виды документов (`document_type`): `incoming_invoice` приходная накладная,
`outgoing_invoice` расходная накладная, `writeoff` акт списания, `internal_transfer`
внутреннее перемещение, `processing` акт переработки, `inventory` инвентаризация,
`sales` акт реализации (только автоматически, раздел «Акт реализации (автоматически)»).

Счета списания (`account`): `staff_meal` 6.06 Питание персонала, `representation` 6.03
Представительские расходы, `dish_removal` 5.07 Удаление блюд со списанием, `spoilage`
Истек срок хранения (порча), `defect` Брак, `dish_development` Проработка блюд,
`marketing` Маркетинг, `other` Прочее.

## Расчёт (packages/backoffice-core/src/store-documents.ts)

Проведённые документы точки по порядку (`date_at`, затем время создания) проигрываются
по каждой паре склад × позиция: количество и сумма.

- Приход: +количество, +сумма строки.
- Расход, списание, реализация: −количество по средней цене (сумма / количество на
  этот момент; при нуле или минусе последняя известная средняя, иначе 0).
- Перемещение: со склада-источника по средней, на склад-получатель с той же суммой.
- Переработка: строки `out` списываются по средней, их сумма делится между строками
  `in` пропорционально количеству.
- Инвентаризация: расчётный остаток на дату документа против фактического; излишек
  приходуется по средней (или последней), недостача списывается по средней.

Все количества точные до 9 знаков, деньги в тийынах, одно округление по строке.

## Чтение: GET .../ops/nomenclature?store=…

Шлюз пропускает только известные виды отчётов, поэтому склад идёт через вид
`nomenclature` (как `menu=dishes` и `realization=`). Право `finance.read`.

- `?store=stores` → `{stores:[{id,name,is_default,deleted}]}`.
- `?store=balances&at=YYYY-MM-DDTHH:mm` (по умолчанию сейчас, Asia/Almaty) →
  `{at, stores:[…], rows:[{store_id,item_id,num,name,type,unit,amount,sum_minor,avg_cost_minor}]}`.
  `amount` — десятичная строка, `sum_minor` и `avg_cost_minor` — строки целых тийынов.
- `?store=documents&from=YYYY-MM-DD&to=YYYY-MM-DD[&type=…][&store_id=…]` →
  `{documents:[{id,document_type,number,date_at,status,store_id,store_to_id,counteragent,account,comment,sum_minor,lines,revision,source,updated_at}],truncated}`.
  Окно не больше 92 дней, до 500 документов.
- `?store=document&id=<uuid>` → `{document:{…шапка, lines:[{line_no,item_id,num,name,type,unit,amount,sum_minor,actual_amount,book_amount,direction,cost_minor}]}}`.
  `cost_minor` — себестоимость строки по расчёту (для расхода, списания, перемещения,
  переработки и разницы инвентаризации); `book_amount` — расчётный остаток для
  инвентаризации на её дату.

Возможности в GET branches/:id `capabilities`: `store_documents: true` (чтение, есть 090 и
права чтения), `store_documents_edit: true` (есть права записи у роли API).

## Команды (POST .../commands, общий конверт P1)

- `store_document_save`: `{id, expected_revision (0 = новый), document_type, date_at
'YYYY-MM-DDTHH:mm' (Алматы), store_id, store_to_id|null, counteragent, account, comment,
lines:[{item_id, amount, sum_minor|null, actual_amount|null, direction|null}], post}`.
  `post: true` сохраняет и проводит. Вид `sales` этой командой не создаётся и не правится.
- `store_document_state`: `{id, expected_revision, state: 'new'|'processed'|'deleted'}`:
  провести, распровести, удалить (удалённый можно вернуть в черновик).

Права: `store_docs.write` (создание, правка, проведение с сегодняшнего дня) и
`store_docs.write_past` (документ с датой до начала сегодняшнего дня, новый или старый).
Управляющий — оба; бухгалтер при включённом калькуляторе и начальник смены —
`store_docs.write`.

## Акт реализации (автоматически)

Как в iiko: продажи дня по техкартам списываются со склада документом «Акт реализации»
(`sales`). Расчёт — `realization.ts` (`?realization=<день>`, см.
[backoffice-realization.md](backoffice-realization.md)); проводит его
`packages/backoffice-core/src/store-sales-acts.ts` (`postSalesActs`).

- Один автоматический документ на склад и день Asia/Almaty: `source='auto'`,
  `source_day` = день, `created_by` NULL, `date_at` = 23:59:59 этого дня по Алматы, статус
  «Проведён». Номер — следующий по виду `sales` точки.
- Строки — списанные товары акта реализации, сложенные по позиции: `item_id`, `amount` (точно до
  9 знаков основной единицы), `sum_minor` и `direction` пустые. Себестоимость не хранится:
  её считает проигрыш склада — средняя по складу на 23:59:59 дня, как у акта списания.
- Склад строки. В iiko склад списания берётся из настроек складов торгового предприятия
  (по группе продукта / месту приготовления). Версия 1 списывает все строки с основного склада
  точки (`bo_stores.is_default`, у владельца «Склад Кухня»); правило вынесено в одну функцию
  (`SalesActRouting`), куда позже подключится таблица «группа / место приготовления → склад».
- Повторное проведение дня идемпотентно: если строки не изменились — документ не трогается
  (ревизия та же); изменились (поздняя выгрузка кассы, отмена) — строки заменяются, ревизия + 1;
  документа нет — создаётся. Если день больше ничего не списывает, акт помечается удалённым
  (`deleted`, `processed_at` NULL), строки остаются, запись не удаляется.
- Позиции, которые акт реализации не смог списать (нет блюда в «Едином меню», нет техкарты,
  блюдо удалено), и замечания раскрытия возвращаются в ответе; проведение они не останавливают.
- Всё в одной транзакции под advisory-блокировкой точки и дня (`bo:store-sales-act:<точка>:<день>`)
  и, в команде и в воркере, под общей блокировкой точки `bo:branch:<id>`: нажатие управляющего
  и ночной воркер не создадут акт дважды (уникальный индекс 090 тоже не даст).
- Править, распровести или удалить автоматический акт вручную нельзя: `store_document_save` и
  `store_document_state` отвечают `INVALID_REQUEST` / `AUTO_DOCUMENT`. Акт меняется только
  повторным проведением дня.

Чтение: акт виден в `?store=documents` (`source: 'auto'`, `source_day`, `sum_minor` =
себестоимость по проигрышу) и в `?store=document&id=` (строки с `cost_minor`).

### Команда `store_sales_act_post`

`POST .../commands`, общий конверт P1 `{request_id, reason, command}`:
`command = {type: 'store_sales_act_post', day: 'YYYY-MM-DD'}` (день Asia/Almaty).

- Флаг `BACKOFFICE_CALCULATOR_ENABLED`; иначе команда неизвестна (`INVALID_REQUEST`).
  Нужны 084 и 086 на чтение, 090 на чтение и запись, иначе `NOT_READY`.
- Право `store_docs.write`; день до сегодняшнего (Алматы) — ещё `store_docs.write_past`, иначе
  `FORBIDDEN` / `STORE_PAST_DATE`. Сегодняшний день можно (акт на текущий момент; ночью воркер
  перепроведёт его). День в будущем — `INVALID_REQUEST` / `SALES_DAY_FUTURE`.
- Нет основного склада, а списывать есть что — `NOT_READY` / `STORE_NO_DEFAULT`; больше 2000
  строк на склад — `INVALID_REQUEST` / `SALES_ACT_TOO_LARGE`.
- Журнал `bo_audit`: действие `store_sales_act_post`, объект — акт основного склада, «до» —
  `{day, documents:[{id,number,store_id,status,revision,lines:[{item_id,amount}]}]}` или пусто.

Ответ:

```
{ day, date_at: 'YYYY-MM-DDT23:59',
  documents: [{ id, number, store_id, status: 'processed'|'deleted', revision,
                lines: <число строк>, action: 'created'|'updated'|'unchanged'|'deleted' }],
  warnings: [{ code: 'no_link'|'no_chart'|'item_missing', channel, catalog_key, kind,
               name, product_name, quantity, item_id|null }],
  item_warnings: [{ code: 'NESTED_NO_CHART'|'CYCLE'|'DEPARTMENT_UNKNOWN'|'ITEM_MISSING'|'NOT_STOCK_ITEM',
                    item_id, name|null }],
  truncated: boolean,
  totals: { positions, sold_quantity, not_written_off, lines } }
```

`documents` пуст, если в день ничего не продано и акта ещё не было. `warnings` — проданные
позиции, которые не списаны (для опции `name` — опция, `product_name` — её позиция).
`NOT_STOCK_ITEM` — позиция вида, который склад не принимает (услуга), она пропущена.

### Ночной воркер

`services/api/src/store-sales-act-worker.ts` (`node services/api/dist/store-sales-act-worker.js`,
`--once` — один проход). Под ролью API, только при `BACKOFFICE_ENABLED=true` и
`BACKOFFICE_CALCULATOR_ENABLED=true`, иначе пишет `disabled` и выходит. Каждые 15 минут для
каждой точки с основным складом проводит последний закрытый день (день закрыт в 04:00 по Алматы
следующего дня, после ночной выгрузки касс) и перепроводит два дня до него (поздняя
синхронизация кассы); изменений нет — ничего не пишет. Действующий — система (`updated_by`
NULL, записи `bo_audit` нет). Склад точки начинается с её первого документа управляющего
(вступительная инвентаризация или приход): дни раньше него воркер не проводит, чтобы загрузка
складов не списала продажи с пустого склада; управляющий может провести такой день командой.
Журнал — только счётчики (`store_sales_acts_tick`: точки, дни, создано, изменено, удалено, без
изменений, пропущено, не списано, ошибки).

Включение — отдельный compose-оверлей `infra/staging/compose.store-sales-acts.yaml` (профиль
`store-sales-acts`, тот же образ API, роль API, без портов); существующие сервисы не меняются.
Права те же, что у кабинета: `nomenclature-owner.mjs grants write` (SELECT, INSERT, UPDATE на
документы и счётчик номеров, INSERT и DELETE на строки); новой миграции нет.

## Установка

Владелец: `infra/staging/store-documents-owner.mjs inspect-090`, `deploy-090`, затем
`grants write`, затем `stores --branch <id>` (склады из выгрузки iiko). Флаг тот же,
что у номенклатуры (BACKOFFICE_CALCULATOR_ENABLED).
