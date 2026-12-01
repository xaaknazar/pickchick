"""«Номенклатура и техкарты» (owner 01.12.2026) in the real back office (Chromium).

See nomenclature-browser.test.mjs. The manager: the section after «Номенклатура», the iiko tabs
with counts, search by артикул, the group filter with subgroups, the cost and food cost on a
chosen date, the card of a заготовка with two dated versions (брутто, нетто, выход, cost of each
line), a nested item opened from a line and back, and the same card on a phone. The shift
manager: no section. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
"""
import json
import sys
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
    tabs = [t.strip() for t in manager.locator('.nomenclature .inventory-tabs button').all_inner_texts()]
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
    phone.close()

    shift = session(config['shift'])
    expect(shift.get_by_test_id('nav-stock')).to_be_attached()
    assert shift.get_by_test_id('nav-nomenclature').count() == 0, 'the shift manager reads no money'
    shift.close()
    browser.close()
    assert not errors, errors
print('nomenclature ui: ok')
