"""«Склад» как в iiko (owner 02-03.12.2026, stage 3) in the real back office (Chromium).

See store-documents-browser.test.mjs: the built cabinet behind its operator proxy, the API
stubbed by the contract. The manager: the tab inside «Номенклатура», the journal and its filter,
the act of realization read only, a new приходная накладная with a client check, posted, then
unposted, deleted and brought back as a draft, a conflict loaded anew, a past document, the
balances of a store at a moment (search, totals, below zero). The shift manager: the past is
closed without store_docs.write_past. The same journal and editor on a phone. Screenshots at
1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
"""
import json
import re
import sys
from datetime import date, timedelta
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

config = json.loads(Path(sys.argv[1]).read_text())
output = Path(config['output'])
today, yesterday = config['today'], config['yesterday']
tomorrow = (date.fromisoformat(today) + timedelta(days=1)).isoformat()
LONG_DASHES = ('—', '–')


def dmy(day):
    return f'{day[8:10]}.{day[5:7]}.{day[0:4]}'

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--lang=ru-RU'])
    errors = []

    def session(credential, width=1440, height=900):
        page = browser.new_page(viewport={'width': width, 'height': height}, device_scale_factor=1,
                                timezone_id='Asia/Almaty', locale='ru-RU')
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(config['url'] + '#nomenclature')
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(credential).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        expect(page.get_by_test_id('nomenclature-mode-store')).to_be_visible(timeout=15000)
        page.get_by_test_id('nomenclature-mode-store').click()
        expect(page.get_by_test_id('store-docs')).to_be_visible()
        return page

    def capture(page, name, full=False):
        if full:
            page.evaluate('window.scrollTo(0, 0)')
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def staff_text(page):
        text = page.locator('main').inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes on the page'
        assert 'тест' not in text.lower(), 'the word «тест» on a staff screen'

    def dialog_text(locator):
        text = locator.inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes in the dialog'
        assert 'тест' not in text.lower(), 'the word «тест» in a dialog'

    def open_doc(page, id):
        page.locator(f'[data-testid="sd-open"][data-id="{id}"]').click()
        expect(page.get_by_test_id('sd-title')).to_be_visible()

    def pick(page, row, label):
        item = page.get_by_test_id('sd-line-item').nth(row)
        item.fill(label)
        item.dispatch_event('change')

    # ---- The journal -------------------------------------------------------------------
    manager = session(config['manager'])
    documents = manager.get_by_test_id('sd-documents')
    expect(documents).to_contain_text('Приходная накладная')
    expect(documents).to_contain_text('ТОО Синтетический поставщик')
    expect(documents).to_contain_text('25 000 ₸')
    expect(documents).to_contain_text('Акт реализации')
    expect(documents).to_contain_text('Истек срок хранения (порча)')
    expect(documents).to_contain_text('Проведён')
    staff_text(manager)
    manager.get_by_test_id('sd-type').select_option('sales')
    expect(documents.locator('tbody tr')).to_have_count(1)
    expect(documents).to_contain_text('Акт реализации')
    manager.get_by_test_id('sd-type').select_option('')
    expect(documents.locator('tbody tr')).to_have_count(5)
    capture(manager, 'store-documents-1440.png', True)

    # ---- The act of realization: read only ---------------------------------------------
    open_doc(manager, config['sales'])
    expect(manager.get_by_test_id('sd-title')).to_have_text('Акт реализации № 1')
    expect(manager.get_by_test_id('sd-auto-note')).to_contain_text('Создан автоматически по продажам дня')
    expect(manager.get_by_test_id('sd-lines')).to_contain_text('С* Синтетическое филе')
    expect(manager.get_by_test_id('sd-actions')).to_have_count(0)
    expect(manager.get_by_test_id('sd-lines-form')).to_have_count(0)
    manager.get_by_test_id('sd-back').click()

    # ---- A new приходная накладная, posted ---------------------------------------------
    manager.get_by_test_id('sd-new').select_option('incoming_invoice')
    expect(manager.get_by_test_id('sd-title')).to_have_text('Приходная накладная: новый документ')
    expect(manager.get_by_test_id('sd-store')).to_have_value(re.compile('.+'))
    assert manager.get_by_test_id('sd-date').input_value().startswith(today)
    expect(manager.locator('#sd-items option[value="С* Синтетическое филе · 00001"]')).to_have_count(1)
    expect(manager.locator('#sd-items option[value="Синтетическая доставка · 00099"]')).to_have_count(0)
    manager.get_by_test_id('sd-counteragent').fill('ТОО Синтетическая птица')
    pick(manager, 0, 'С* Синтетическое филе · 00001')
    manager.get_by_test_id('sd-line-amount').nth(0).fill('2,5')
    manager.get_by_test_id('sd-line-sum').nth(0).fill('5 000,50')
    line = manager.get_by_test_id('sd-line').nth(0)
    expect(line).to_contain_text('кг')
    expect(line).to_contain_text('2 000,20 ₸')
    expect(manager.get_by_test_id('sd-totals')).to_contain_text('5 000,50 ₸')
    # The client check: an empty second line is refused before any command.
    manager.get_by_test_id('sd-line-add').click()
    manager.get_by_test_id('sd-post').click()
    expect(manager.get_by_test_id('sd-error')).to_contain_text('Строка 2: выберите позицию из списка.')
    manager.get_by_test_id('sd-line-remove').nth(1).click()
    expect(manager.get_by_test_id('sd-line')).to_have_count(1)
    manager.get_by_test_id('sd-post').click()
    expect(manager.get_by_test_id('sd-title')).to_have_text('Приходная накладная № 2')
    expect(manager.get_by_test_id('sd-status')).to_have_text('Проведён')
    expect(manager.get_by_test_id('sd-save')).to_be_visible()
    expect(manager.get_by_test_id('sd-post')).to_have_count(0)
    expect(manager.get_by_test_id('sd-counteragent')).to_have_value('ТОО Синтетическая птица')
    expect(manager.get_by_test_id('sd-line-amount')).to_have_value('2,5')
    staff_text(manager)
    capture(manager, 'store-document-invoice-1440.png', True)

    # ---- Unpost, delete, bring back ----------------------------------------------------
    manager.get_by_test_id('sd-unpost').click()
    expect(manager.get_by_test_id('sd-status')).to_have_text('Не проведён')
    expect(manager.get_by_test_id('sd-post')).to_be_visible()
    manager.get_by_test_id('sd-delete').click()
    expect(manager.get_by_test_id('sd-delete-dialog')).to_be_visible()
    manager.get_by_test_id('sd-delete-confirm').click()
    expect(manager.get_by_test_id('sd-status')).to_have_text('Удалён')
    expect(manager.get_by_test_id('sd-lines-form')).to_have_count(0)
    manager.get_by_test_id('sd-restore').click()
    expect(manager.get_by_test_id('sd-status')).to_have_text('Не проведён')
    manager.get_by_test_id('sd-back').click()
    expect(documents).to_contain_text('ТОО Синтетическая птица')

    # ---- A conflict: someone changed the document after it was opened ---------------------
    open_doc(manager, config['raced'])
    expect(manager.get_by_test_id('sd-account')).to_have_value('staff_meal')
    manager.get_by_test_id('sd-comment').fill('Обед смены')
    manager.get_by_test_id('sd-save').click()
    expect(manager.get_by_test_id('sd-error')).to_contain_text('изменили в другом окне')
    manager.get_by_test_id('sd-reload').click()
    expect(manager.get_by_test_id('sd-error')).to_have_count(0)
    expect(manager.get_by_test_id('sd-comment')).to_have_value('')
    manager.get_by_test_id('sd-comment').fill('Обед смены')
    manager.get_by_test_id('sd-save').click()
    expect(manager.get_by_test_id('sd-error')).to_have_count(0)
    expect(manager.get_by_test_id('sd-comment')).to_have_value('Обед смены')
    manager.get_by_test_id('sd-back').click()

    # ---- The past with store_docs.write_past ---------------------------------------------
    open_doc(manager, config['old_writeoff'])
    expect(manager.get_by_test_id('sd-save')).to_be_enabled()
    expect(manager.get_by_test_id('sd-past-hint')).to_be_hidden()
    manager.get_by_test_id('sd-back').click()

    # ---- Balances of a store at a moment -------------------------------------------------
    manager.get_by_test_id('sd-view-balances').click()
    manager.get_by_test_id('sd-balances-at').fill(f'{today}T23:59')
    balances = manager.get_by_test_id('sd-balances')
    # 10 kg in at 200 000 tiyn, 1.2 kg sold, 0.3 kg written off; 5 l oil in, 0.5 l written off.
    expect(balances).to_contain_text('С* Синтетическое филе')
    expect(balances).to_contain_text('8,5')
    expect(balances).to_contain_text('17 000 ₸')
    expect(balances).to_contain_text('4,5')
    total = manager.get_by_test_id('sd-balances-total')
    expect(total).to_contain_text('Склад Кухня')
    expect(total).to_contain_text('21 500 ₸')
    manager.get_by_test_id('sd-balances-search').fill('00002')
    expect(balances.locator('tbody tr')).to_have_count(1)
    expect(balances).to_contain_text('С* Синтетическое масло')
    manager.get_by_test_id('sd-balances-search').fill('')
    bar = manager.get_by_test_id('sd-balances-store')
    bar.select_option(label='Склад Бар')
    expect(balances.locator('.md-warn')).to_have_text('-2')
    expect(total).to_contain_text('В минусе')
    staff_text(manager)
    capture(manager, 'store-balances-1440.png', True)
    manager.get_by_test_id('sd-balances-at').fill(f'{yesterday}T08:00')
    expect(manager.get_by_test_id('store-docs')).to_contain_text('остатков нет')

    # ---- «Сформировать акт реализации» за вчера ------------------------------------------
    manager.get_by_test_id('sd-view-documents').click()
    manager.get_by_test_id('sd-sales-act').click()
    sales = manager.get_by_test_id('sd-sales-dialog')
    expect(sales).to_be_visible()
    expect(manager.get_by_test_id('sd-sales-day')).to_have_value(yesterday)
    assert manager.get_by_test_id('sd-sales-day').get_attribute('max') == today
    manager.get_by_test_id('sd-sales-day').fill(tomorrow)
    expect(manager.get_by_test_id('sd-sales-run')).to_be_disabled()
    expect(manager.get_by_test_id('sd-sales-hint')).to_contain_text('Будущий день')
    manager.get_by_test_id('sd-sales-day').fill(yesterday)
    expect(manager.get_by_test_id('sd-sales-hint')).to_be_hidden()
    manager.get_by_test_id('sd-sales-run').click()
    expect(manager.get_by_test_id('sd-sales-headline')).to_have_text(
        f'Акт за {dmy(yesterday)} проведён: 2 позиции')
    expect(manager.get_by_test_id('sd-sales-documents')).to_contain_text(
        'Акт реализации № 1, Склад Кухня: 2 позиции')
    warnings = manager.get_by_test_id('sd-sales-warnings')
    expect(warnings).to_contain_text('Не списано: Синтетический бургер × 2 (нет связи с меню)')
    expect(warnings).to_contain_text(
        'Не списано: Синтетический сырный соус (Синтетический бургер) × 1 (нет техкарты)')
    dialog_text(sales)
    capture(manager, 'store-sales-act-1440.png')
    manager.get_by_test_id('sd-sales-open').click()
    expect(sales).to_have_count(0)
    expect(manager.get_by_test_id('sd-title')).to_have_text('Акт реализации № 1')
    expect(manager.get_by_test_id('sd-auto-note')).to_contain_text(dmy(yesterday))
    expect(manager.get_by_test_id('sd-lines')).to_contain_text('С* Синтетический соус')
    expect(manager.get_by_test_id('sd-lines').locator('tbody tr')).to_have_count(2)
    expect(manager.get_by_test_id('sd-totals')).to_contain_text('Себестоимость')
    expect(manager.get_by_test_id('sd-actions')).to_have_count(0)
    expect(manager.get_by_test_id('sd-save')).to_have_count(0)
    expect(manager.get_by_test_id('sd-delete')).to_have_count(0)
    manager.get_by_test_id('sd-back').click()

    # ---- «Ввод остатков из iiko»: .xlsx of the kitchen ------------------------------------
    manager.get_by_test_id('sd-opening').click()
    opening = manager.get_by_test_id('sd-opening-dialog')
    expect(opening).to_be_visible()
    expect(manager.get_by_test_id('sd-opening-store')).to_have_value(re.compile('.+'))
    manager.get_by_test_id('sd-opening-date').fill(f'{yesterday}T00:00')
    manager.get_by_test_id('sd-opening-file').set_input_files(config['opening_xlsx'])
    summary = manager.get_by_test_id('sd-opening-summary')
    expect(summary).to_contain_text('Строк в отчёте5')
    expect(summary).to_contain_text('Найдено2')
    expect(summary).to_contain_text('Не найдено2')
    expect(summary).to_contain_text('Нулевые1')
    expect(summary).to_contain_text('26 500,50 ₸')
    expect(manager.get_by_test_id('sd-opening-other')).to_contain_text('Склад Бар')
    expect(manager.get_by_test_id('sd-opening-unmatched')).to_be_visible()
    rows = manager.get_by_test_id('sd-opening-rows')
    expect(rows.locator('tbody tr')).to_have_count(5)
    manager.get_by_test_id('sd-opening-filter').select_option('unmatched')
    expect(rows.locator('tbody tr')).to_have_count(2)
    expect(rows).to_contain_text('С* Неизвестная позиция')
    expect(rows).to_contain_text('нет в номенклатуре')
    expect(rows).to_contain_text('позиция удалена или это услуга')
    manager.get_by_test_id('sd-opening-filter').select_option('')
    expect(manager.get_by_test_id('sd-opening-past-hint')).to_have_count(0)
    expect(manager.get_by_test_id('sd-opening-create')).to_have_text('Создать документ')
    dialog_text(opening)
    capture(manager, 'store-opening-1440.png')
    manager.get_by_test_id('sd-opening-create').click()
    expect(manager.get_by_test_id('sd-opening-result')).to_contain_text('Создан черновик приходной накладной')
    expect(manager.get_by_test_id('sd-opening-create')).to_be_disabled()
    manager.get_by_test_id('sd-opening-open').click()
    expect(opening).to_have_count(0)
    expect(manager.get_by_test_id('sd-title')).to_have_text('Приходная накладная № 3')
    expect(manager.get_by_test_id('sd-status')).to_have_text('Не проведён')
    expect(manager.get_by_test_id('sd-counteragent')).to_have_value('Ввод остатков iiko')
    expect(manager.get_by_test_id('sd-comment')).to_have_value(
        'Ввод остатков из iiko: Остатки на складах кухня.xlsx')
    expect(manager.get_by_test_id('sd-line')).to_have_count(2)
    expect(manager.get_by_test_id('sd-line-amount').nth(0)).to_have_value('12,5')
    expect(manager.get_by_test_id('sd-line-sum').nth(0)).to_have_value('25000,50')
    expect(manager.get_by_test_id('sd-totals')).to_contain_text('26 500,50 ₸')
    # The manager checks the draft and posts it, as in iiko.
    manager.get_by_test_id('sd-post').click()
    expect(manager.get_by_test_id('sd-status')).to_have_text('Проведён')
    manager.get_by_test_id('sd-back').click()
    expect(documents).to_contain_text('Ввод остатков iiko')
    manager.close()

    # ---- The shift manager: no right to the past ------------------------------------------
    shift = session(config['shift'])
    shift.on('dialog', lambda dialog: dialog.accept())
    open_doc(shift, config['old_writeoff'])
    expect(shift.get_by_test_id('sd-save')).to_be_disabled()
    expect(shift.get_by_test_id('sd-delete')).to_be_disabled()
    expect(shift.get_by_test_id('sd-past-hint')).to_be_visible()
    expect(shift.get_by_test_id('sd-past-hint')).to_contain_text('раньше сегодняшнего дня')
    expect(shift.get_by_test_id('sd-lines-form')).to_have_count(0)
    shift.get_by_test_id('sd-back').click()
    shift.get_by_test_id('sd-new').select_option('writeoff')
    expect(shift.get_by_test_id('sd-post')).to_be_enabled()
    shift.get_by_test_id('sd-date').fill(f'{yesterday}T10:00')
    expect(shift.get_by_test_id('sd-post')).to_be_disabled()
    expect(shift.get_by_test_id('sd-past-hint')).to_be_visible()
    shift.get_by_test_id('sd-date').fill(f'{today}T10:00')
    expect(shift.get_by_test_id('sd-post')).to_be_enabled()
    expect(shift.get_by_test_id('sd-past-hint')).to_be_hidden()
    staff_text(shift)
    shift.get_by_test_id('sd-back').click()
    expect(shift.get_by_test_id('sd-documents')).to_be_visible()
    # The act of realization: yesterday is closed, today is open (nothing is sent).
    shift.get_by_test_id('sd-sales-act').click()
    expect(shift.get_by_test_id('sd-sales-day')).to_have_value(yesterday)
    expect(shift.get_by_test_id('sd-sales-run')).to_be_disabled()
    expect(shift.get_by_test_id('sd-sales-hint')).to_contain_text('только управляющий')
    assert shift.get_by_test_id('sd-sales-day').get_attribute('min') == today
    shift.get_by_test_id('sd-sales-day').fill(today)
    expect(shift.get_by_test_id('sd-sales-run')).to_be_enabled()
    shift.get_by_test_id('sd-sales-dialog').get_by_test_id('nm-close').click()
    expect(shift.get_by_test_id('sd-sales-dialog')).to_have_count(0)
    # Opening balances from a CSV in Windows-1251: read, but the past is closed.
    shift.get_by_test_id('sd-opening').click()
    shift.get_by_test_id('sd-opening-file').set_input_files(config['opening_csv'])
    expect(shift.get_by_test_id('sd-opening-summary')).to_contain_text('Найдено1')
    expect(shift.get_by_test_id('sd-opening-summary')).to_contain_text('5 000,50 ₸')
    expect(shift.get_by_test_id('sd-opening-rows')).to_contain_text('С* Синтетическое филе')
    expect(shift.get_by_test_id('sd-opening-create')).to_be_enabled()
    shift.get_by_test_id('sd-opening-date').fill(f'{yesterday}T00:00')
    expect(shift.get_by_test_id('sd-opening-past-hint')).to_contain_text('раньше сегодняшнего дня')
    expect(shift.get_by_test_id('sd-opening-create')).to_be_disabled()
    dialog_text(shift.get_by_test_id('sd-opening-dialog'))
    shift.get_by_test_id('sd-opening-dialog').get_by_test_id('nm-close').click()
    shift.close()

    # ---- The phone -----------------------------------------------------------------------
    phone = session(config['manager'], 390, 844)
    expect(phone.get_by_test_id('sd-documents')).to_contain_text('Приходная накладная')
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the journal scrolls the page sideways on a phone: {width}'
    capture(phone, 'store-documents-390.png', True)
    phone.get_by_test_id('sd-new').select_option('internal_transfer')
    expect(phone.get_by_test_id('sd-store-to')).to_be_visible()
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the document scrolls the page sideways on a phone: {width}'
    capture(phone, 'store-document-390.png', True)
    phone.get_by_test_id('sd-back').click()
    phone.get_by_test_id('sd-opening').click()
    phone.get_by_test_id('sd-opening-file').set_input_files(config['opening_xlsx'])
    expect(phone.get_by_test_id('sd-opening-summary')).to_contain_text('Найдено2')
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the import scrolls the page sideways on a phone: {width}'
    width = phone.get_by_test_id('sd-opening-dialog').evaluate('d => d.scrollWidth - d.clientWidth')
    assert width <= 0, f'the import dialog scrolls sideways on a phone: {width}'
    capture(phone, 'store-opening-390.png')
    phone.close()
    browser.close()
    assert not errors, errors
print('store documents ui: ok')
