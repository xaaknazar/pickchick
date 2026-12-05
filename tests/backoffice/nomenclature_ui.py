"""«Номенклатура и техкарты» (owner 01.12.2026) in the real back office (Chromium).

See nomenclature-browser.test.mjs. The manager: the section after «Номенклатура», the iiko tabs
with counts, search by артикул, the group filter with subgroups, the cost and food cost on a
chosen date, the card of a заготовка with two dated versions (брутто, нетто, выход, cost of each
line), a nested item opened from a line and back, and the same card on a phone. The shift
manager: no section. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
"""
import json
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

config = json.loads(Path(sys.argv[1]).read_text())
output = Path(config['output'])
items = config['items']
LONG_DASHES = ('—', '–')

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--lang=ru-RU'])
    errors = []

    def session(credential, width=1440, height=900):
        page = browser.new_page(viewport={'width': width, 'height': height}, device_scale_factor=1,
                                timezone_id='Asia/Almaty', locale='ru-RU', accept_downloads=True)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(config['url'] + '#nomenclature')
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(credential).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        page.wait_for_function("() => !document.body.innerText.includes('Загружаем данные')")
        return page

    def capture(page, name, full=False):
        if full:
            page.evaluate('window.scrollTo(0, 0)')
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def nav(page, section):
        item = page.get_by_test_id('nav-' + section)
        if not item.is_visible():
            page.get_by_test_id('navigation-toggle').click()
        item.click()

    def on_date(page, day):
        date = page.get_by_test_id('nomenclature-date')
        date.fill(day)
        date.blur()
        expect(page.get_by_test_id('nomenclature-rows')).to_be_visible()
        page.wait_for_function(
            "() => !document.body.innerText.includes('Загружаем номенклатуру')")

    def row(page, name):
        return page.get_by_test_id('nomenclature-rows').locator('tr', has=page.get_by_role('button', name=name, exact=True))

    def no_long_dashes(page):
        text = page.locator('main').inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes on the page'

    manager = session(config['manager'])
    nav(manager, 'nomenclature')
    expect(manager.get_by_test_id('nomenclature')).to_be_visible()
    order = manager.locator('.nav-item').all_inner_texts()
    names = [t.strip() for t in order]
    assert names.index('Номенклатура') == names.index('Меню и цены') + 1, names
    on_date(manager, '2026-12-01')
    tabs = [t.strip() for t in manager.locator('.nomenclature .inventory-tabs:not(.nm-modes) button').all_inner_texts()]
    assert tabs == ['Все 11', 'Блюда 2', 'Товары 4', 'Модификаторы 1', 'Заготовки 3', 'Услуги 1'], tabs
    burger = row(manager, 'Синтетический бургер')
    expect(burger).to_contain_text('303,62 ₸')
    expect(burger).to_contain_text('2 500 ₸')
    expect(burger).to_contain_text('12,1 %')
    expect(row(manager, 'Д Синтетический бургер')).to_contain_text('353,62 ₸')
    expect(row(manager, 'П* Синтетическое филе маринованное')).to_contain_text('2 001 ₸')
    expect(row(manager, 'П* Синтетическое филе маринованное')).to_contain_text('2 версии')
    capture(manager, 'nomenclature-list-1440.png', True)
    # Tabs, search by артикул, group with subgroups, deleted.
    manager.get_by_test_id('nomenclature-tab-GOODS').click()
    expect(manager.get_by_test_id('nomenclature-shown')).to_have_text('Показано 4 из 11')
    manager.get_by_test_id('nomenclature-deleted').check()
    expect(manager.get_by_test_id('nomenclature-shown')).to_have_text('Показано 5 из 12')
    expect(row(manager, 'С* Синтетическое старое')).to_contain_text('удалён')
    manager.get_by_test_id('nomenclature-deleted').uncheck()
    manager.get_by_test_id('nomenclature-tab-ALL').click()
    manager.get_by_test_id('nomenclature-search').fill('00012')
    expect(manager.get_by_test_id('nomenclature-shown')).to_have_text('Показано 1 из 11')
    expect(manager.get_by_test_id('nomenclature-search')).to_be_focused()
    manager.get_by_test_id('nomenclature-search').fill('')
    manager.get_by_test_id('nomenclature-group').select_option(label='  Синтетические заготовки')
    expect(manager.get_by_test_id('nomenclature-shown')).to_have_text('Показано 3 из 11')
    manager.get_by_test_id('nomenclature-group').select_option(label='Синтетическая кухня')
    expect(manager.get_by_test_id('nomenclature-shown')).to_have_text('Показано 9 из 11')
    with manager.expect_download() as file:
        manager.get_by_test_id('nomenclature-csv').click()
    raw = Path(file.value.path()).read_bytes()
    assert raw.startswith(b'\xef\xbb\xbf'), 'CSV must start with a UTF-8 BOM'
    assert 'Синтетический бургер' in raw.decode('utf-8-sig')
    manager.get_by_test_id('nomenclature-group').select_option(value='')
    # The card of a заготовка: two versions, the one in force first chosen.
    row(manager, 'П* Синтетическое филе маринованное').get_by_role('button').first.click()
    expect(manager.get_by_test_id('nomenclature-card-title')).to_have_text('П* Синтетическое филе маринованное')
    versions = [t.strip() for t in manager.get_by_test_id('nomenclature-version').all_inner_texts()]
    assert versions == ['с 01.12.2026 · действует', 'с 01.11.2026 по 30.11.2026'], versions
    lines = manager.get_by_test_id('nomenclature-chart-lines')
    expect(lines).to_contain_text('0,95')
    expect(lines).to_contain_text('2 000 ₸')
    expect(manager.get_by_test_id('nomenclature')).to_contain_text('Синтетическая технология')
    expect(manager.get_by_test_id('nomenclature')).to_contain_text('Б* Синтетическое филе жареное')
    capture(manager, 'nomenclature-card-1440.png', True)
    manager.get_by_test_id('nomenclature-version').nth(1).click()
    expect(lines).to_contain_text('0,0005')
    expect(manager.get_by_test_id('nomenclature')).to_contain_text('2 200,05 ₸')
    # A line opens its item; «Назад» returns to the card.
    manager.get_by_test_id('nomenclature-chart-lines').get_by_role('button', name='С* Синтетическое филе', exact=True).click()
    expect(manager.get_by_test_id('nomenclature-card-title')).to_have_text('С* Синтетическое филе')
    manager.get_by_test_id('nomenclature-back').click()
    expect(manager.get_by_test_id('nomenclature-card-title')).to_have_text('П* Синтетическое филе маринованное')
    manager.get_by_test_id('nomenclature-back').click()
    expect(manager.get_by_test_id('nomenclature-rows')).to_be_visible()
    no_long_dashes(manager)

    # Editing (owner 02.12.2026: the back office is the master, edited as in iiko).
    tomorrow_day = datetime.now(ZoneInfo('Asia/Almaty')) + timedelta(days=1)
    tomorrow, tomorrow_dmy = tomorrow_day.strftime('%Y-%m-%d'), tomorrow_day.strftime('%d.%m.%Y')
    card = manager.get_by_test_id('nomenclature')
    title = manager.get_by_test_id('nomenclature-card-title')
    manager.get_by_test_id('nomenclature-new').click()
    d = manager.get_by_test_id('nm-item-dialog')
    expect(d).to_be_visible()
    d.get_by_test_id('nm-item-save').click()
    expect(d).to_contain_text('Укажите название.')
    d.get_by_test_id('nm-name').fill('Синтетический сахар')
    d.get_by_test_id('nm-unit').select_option(index=1)
    d.get_by_test_id('nm-accounting').select_option(index=1)
    d.get_by_test_id('nm-price').fill('150,50')
    d.get_by_test_id('nm-container-add').click()
    pack = d.locator('.nm-container').first.locator('input')
    pack.nth(0).fill('Синтетический мешок')
    pack.nth(1).fill('25')
    capture(manager, 'nomenclature-item-dialog-1440.png')
    d.get_by_test_id('nm-item-save').click()
    expect(d).not_to_be_attached()
    expect(title).to_have_text('Синтетический сахар')
    expect(card).to_contain_text('00042')
    expect(card).to_contain_text('150,5')
    expect(card).to_contain_text('Синтетический мешок')
    expect(card).to_contain_text('Изменено в бэк-офисе')
    # The card again: the price, with the edit token of the new card.
    manager.get_by_test_id('nomenclature-edit').click()
    d = manager.get_by_test_id('nm-item-dialog')
    d.get_by_test_id('nm-price').fill('200')
    d.get_by_test_id('nm-item-save').click()
    expect(d).not_to_be_attached()
    expect(card).to_contain_text('200 ₸')
    # Delete and restore, as iiko does.
    manager.get_by_test_id('nomenclature-state').click()
    manager.get_by_test_id('nm-state-save').click()
    expect(card).to_contain_text('Удалён')
    expect(manager.get_by_test_id('nomenclature-edit')).to_be_disabled()
    manager.get_by_test_id('nomenclature-state').click()
    manager.get_by_test_id('nm-state-save').click()
    expect(manager.get_by_test_id('nomenclature-edit')).to_be_enabled()
    manager.get_by_test_id('nomenclature-back').click()
    expect(row(manager, 'Синтетический сахар')).to_contain_text('изменено в бэк-офисе')

    # A new version of the tech card from tomorrow: брутто, потери, нетто, cost change.
    row(manager, 'Синтетический соус').get_by_role('button').first.click()
    expect(title).to_have_text('Синтетический соус')
    manager.get_by_test_id('nomenclature-version-new').click()
    d = manager.get_by_test_id('nm-chart-dialog')
    expect(d).to_be_visible()
    d.get_by_test_id('nm-date').fill(tomorrow)
    line = d.get_by_test_id('nm-line').first
    expect(line.get_by_test_id('nm-line-item')).to_have_value('С* Синтетическое масло · 00002')
    line.get_by_test_id('nm-line-gross').fill('0,08')
    expect(line.get_by_test_id('nm-line-net')).to_have_value('0,08')
    line.get_by_test_id('nm-line-cold').fill('25')
    expect(line.get_by_test_id('nm-line-net')).to_have_value('0,06')
    expect(line.get_by_test_id('nm-line-out')).to_have_value('0,06')
    line.get_by_test_id('nm-line-hot').fill('50')
    expect(line.get_by_test_id('nm-line-out')).to_have_value('0,03')
    expect(d.get_by_test_id('nm-totals')).to_contain_text('Изменения в рецепте изменят себестоимость на')
    expect(d.get_by_test_id('nm-totals')).to_contain_text('+')
    d.get_by_test_id('nm-line-add').click()
    expect(d.get_by_test_id('nm-line')).to_have_count(2)
    d.get_by_test_id('nm-chart-save').click()
    expect(d).to_contain_text('Строка 2')
    d.get_by_test_id('nm-line-remove').nth(1).click()
    capture(manager, 'nomenclature-chart-dialog-1440.png')
    d.get_by_test_id('nm-chart-save').click()
    expect(d).not_to_be_attached()
    versions = [t.strip() for t in manager.get_by_test_id('nomenclature-version').all_inner_texts()]
    assert versions[0] == f'с {tomorrow_dmy}', versions
    assert len(versions) == 2, versions
    # The same date again: iiko asks to overwrite.
    manager.get_by_test_id('nomenclature-version-new').click()
    d = manager.get_by_test_id('nm-chart-dialog')
    d.get_by_test_id('nm-date').fill(tomorrow)
    d.get_by_test_id('nm-yield').fill('3')
    d.get_by_test_id('nm-chart-save').click()
    expect(d).to_contain_text('уже существует')
    d.get_by_test_id('nm-chart-save').click()
    expect(d).not_to_be_attached()
    # The card re-renders after the dialog closes; wait for it instead of counting at once.
    expect(manager.get_by_test_id('nomenclature-version')).to_have_count(2)
    # Delete the new version: the old one runs again without an end.
    manager.get_by_test_id('nomenclature-version').first.click()
    expect(card).to_contain_text('3 порц')
    manager.get_by_test_id('nomenclature-version-delete').click()
    manager.get_by_test_id('nm-chart-delete').click()
    expect(manager.get_by_test_id('nomenclature-version')).to_have_count(1)
    expect(manager.get_by_test_id('nomenclature-version').first).to_contain_text('с 01.11.2026')
    no_long_dashes(manager)
    manager.close()

    phone = session(config['manager'], 390, 844)
    nav(phone, 'nomenclature')
    on_date(phone, '2026-12-01')
    row(phone, 'Синтетический бургер').get_by_role('button').first.click()
    expect(phone.get_by_test_id('nomenclature-card-title')).to_have_text('Синтетический бургер')
    expect(phone.get_by_test_id('nomenclature')).to_contain_text('Синтетический соус')
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the card scrolls sideways on a phone: {width}'
    capture(phone, 'nomenclature-card-390.png', True)
    phone.get_by_test_id('nomenclature-version-new').click()
    d = phone.get_by_test_id('nm-chart-dialog')
    expect(d).to_be_visible()
    over = d.evaluate('(el) => el.scrollWidth - el.clientWidth')
    assert over <= 0, f'the tech card dialog scrolls sideways on a phone: {over}'
    capture(phone, 'nomenclature-chart-dialog-390.png')
    d.get_by_test_id('nm-close').click()
    expect(d).not_to_be_attached()
    phone.close()

    shift = session(config['shift'])
    expect(shift.get_by_test_id('nav-stock')).to_be_attached()
    assert shift.get_by_test_id('nav-nomenclature').count() == 0, 'the shift manager reads no money'
    shift.close()
    browser.close()
    assert not errors, errors
print('nomenclature ui: ok')
