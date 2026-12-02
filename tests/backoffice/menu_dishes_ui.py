"""«Меню и блюда» (owner 02.12.2026: the menu as in iiko) in the real back office (Chromium).

See menu-dishes-browser.test.mjs. The manager: the tab inside «Номенклатура», the summary per
channel, the hall links of the menu sheets marked to check, the Glovo wrapper suggested by its
card and accepted, the confirmation of the rest, a link removed and set again from the list by
артикул (goods are offered for an option, as in iiko's modifier scheme), then a new publication
with another hall price shown under «Цены расходятся», «Добавить в меню» from the card of a dish
without a product (the draft of «Меню и цены» and the hall link), and the same table on a phone. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
"""
import json
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

config = json.loads(Path(sys.argv[1]).read_text())
output = Path(config['output'])
LONG_DASHES = ('—', '–')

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
        page.wait_for_function("() => !document.body.innerText.includes('Загружаем данные')")
        return page

    def capture(page, name, full=False):
        if full:
            page.evaluate('window.scrollTo(0, 0)')
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def open_menu(page):
        page.get_by_test_id('nomenclature-mode-menu').click()
        expect(page.get_by_test_id('menu-dishes')).to_be_visible()
        expect(page.get_by_test_id('md-row-burger')).to_be_visible()

    def cell(page, key, channel):
        return page.get_by_test_id(f'md-cell-{key}-{channel}')

    def shown(page):
        return [r.get_attribute('data-testid')[len('md-row-'):]
                for r in page.locator('[data-testid^="md-row-"]').all()]

    def no_long_dashes(page):
        text = page.locator('main').inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes on the page'

    manager = session(config['manager'])
    expect(manager.get_by_test_id('nomenclature')).to_be_visible()
    expect(manager.get_by_test_id('nomenclature-mode-items')).to_have_attribute('aria-pressed', 'true')
    open_menu(manager)
    summary = manager.get_by_test_id('md-summary')
    expect(summary).to_contain_text('Glovo')
    expect(summary).to_contain_text('проверить 2')
    hall = cell(manager, 'burger', 'hall')
    expect(hall).to_contain_text('Синтетический бургер · 00021')
    expect(hall).to_contain_text('из таблицы меню, проверьте')
    expect(cell(manager, 'burger:sauce:sauce', 'hall')).to_contain_text('00031')
    glovo = cell(manager, 'burger', 'glovo')
    expect(glovo).to_contain_text('Предложено:')
    expect(glovo).to_contain_text('Д Синтетический бургер · 00022')
    expect(cell(manager, 'cola', 'hall').get_by_test_id('md-edit')).to_have_text('Привязать')
    no_long_dashes(manager)
    capture(manager, 'menu-dishes-1440.png', True)

    # Filters and search.
    manager.get_by_test_id('md-filter-unlinked').click()
    # Glovo of the sauce: the synthetic wrapper has no modifier scheme, so nothing is guessed.
    assert shown(manager) == ['burger', 'burger:sauce:sauce', 'cola'], shown(manager)
    expect(cell(manager, 'burger:sauce:sauce', 'glovo').get_by_test_id('md-edit')).to_have_text('Привязать')
    manager.get_by_test_id('md-filter-check').click()
    assert shown(manager) == ['burger', 'burger:sauce:sauce'], shown(manager)
    manager.get_by_test_id('md-search').fill('00031')
    assert shown(manager) == ['burger:sauce:sauce'], shown(manager)
    expect(manager.get_by_test_id('md-search')).to_be_focused()
    manager.get_by_test_id('md-search').fill('')
    manager.get_by_test_id('md-filter-all').click()

    # The suggestion of Glovo: its card holds the hall dish.
    glovo.get_by_test_id('md-accept').click()
    d = manager.get_by_test_id('md-accept-dialog')
    expect(d).to_contain_text('Д Синтетический бургер · 00022')
    d.get_by_test_id('md-accept-save').click()
    expect(d).not_to_be_attached()
    expect(glovo).not_to_contain_text('Предложено:')
    expect(glovo).to_contain_text('Д Синтетический бургер · 00022')

    # The rest of the sheet links confirmed at once.
    expect(manager.get_by_test_id('md-confirm')).to_have_text('Подтвердить проверенные и предложенные (2)')
    manager.get_by_test_id('md-confirm').click()
    d = manager.get_by_test_id('md-confirm-dialog')
    expect(d).to_be_visible()
    capture(manager, 'menu-dishes-confirm-1440.png')
    d.get_by_test_id('md-confirm-save').click()
    expect(d).not_to_be_attached()
    expect(hall).not_to_contain_text('проверьте')
    expect(manager.get_by_test_id('md-confirm')).not_to_be_attached()

    # A link removed and set again from the list, by артикул.
    sauce = cell(manager, 'burger:sauce:sauce', 'hall')
    sauce.get_by_test_id('md-edit').click()
    d = manager.get_by_test_id('md-link-dialog')
    d.get_by_test_id('md-unlink').click()
    expect(d).not_to_be_attached()
    expect(sauce.get_by_test_id('md-edit')).to_have_text('Привязать')
    sauce.get_by_test_id('md-edit').click()
    d = manager.get_by_test_id('md-link-dialog')
    d.get_by_test_id('md-dish').fill('нет такого')
    d.get_by_test_id('md-save').click()
    expect(d).to_contain_text('Выберите позицию из списка.')
    options = d.locator('#md-dishes option').evaluate_all('(o) => o.map((x) => x.value)')
    assert 'Синтетический соус · 00031' in options, options
    # Goods may be options too (the owner's dips are goods in iiko); a заготовка never.
    assert 'С* Синтетическое масло · 00002' in options, options
    assert not any(o.startswith('П* ') for o in options), options
    d.get_by_test_id('md-dish').fill('Синтетический соус · 00031')
    d.get_by_test_id('md-save').click()
    expect(d).not_to_be_attached()
    expect(sauce).to_contain_text('Синтетический соус · 00031')

    # A new publication with another hall price: «Цены расходятся».
    Path(config['republish']).write_text('1')
    for _ in range(120):
        if Path(config['republish'] + '.done').exists():
            break
        time.sleep(0.25)
    else:
        raise AssertionError('no new publication')
    manager.reload()
    expect(manager.locator('.user')).to_be_visible()
    open_menu(manager)
    manager.get_by_test_id('md-filter-prices').click()
    assert shown(manager) == ['burger'], shown(manager)
    expect(hall).to_contain_text('2 600')
    expect(hall).to_contain_text('2 500')
    capture(manager, 'menu-dishes-prices-1440.png', True)

    # «Добавить в меню»: the linked burger has no button; the wings become a draft product.
    manager.get_by_test_id('nomenclature-mode-items').click()
    title = manager.get_by_test_id('nomenclature-card-title')
    manager.get_by_role('button', name='Синтетический бургер', exact=True).click()
    expect(title).to_have_text('Синтетический бургер')
    expect(manager.locator('.nomenclature-facts').first).to_contain_text('Позиция меню в зале')
    expect(manager.get_by_test_id('nomenclature-edit')).to_be_visible()
    expect(manager.get_by_test_id('nomenclature-menu-add')).not_to_be_attached()
    manager.get_by_test_id('nomenclature-back').click()
    manager.get_by_role('button', name='Синтетические крылья', exact=True).click()
    expect(title).to_have_text('Синтетические крылья')
    manager.get_by_test_id('nomenclature-menu-add').click()
    d = manager.get_by_test_id('menu-add-dialog')
    expect(d).to_contain_text('1 800')
    expect(d.get_by_test_id('menu-add-category')).to_have_value('main')
    no_long_dashes(manager)
    capture(manager, 'menu-dishes-add-1440.png')
    d.get_by_test_id('menu-add-save').click()
    expect(d).not_to_be_attached()
    expect(manager.locator('.nomenclature-facts').first).to_contain_text(
        'Синтетические крылья (в черновике, появится после публикации меню)')
    expect(manager.get_by_test_id('nomenclature-menu-add')).not_to_be_attached()
    manager.get_by_test_id('nomenclature-back').click()
    open_menu(manager)
    expect(manager.get_by_test_id('md-drafts')).to_contain_text('Синтетические крылья')
    manager.close()

    phone = session(config['manager'], 390, 844)
    open_menu(phone)
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the menu table scrolls the page sideways on a phone: {width}'
    capture(phone, 'menu-dishes-390.png', True)
    cell(phone, 'cola', 'hall').get_by_test_id('md-edit').click()
    d = phone.get_by_test_id('md-link-dialog')
    over = d.evaluate('(el) => el.scrollWidth - el.clientWidth')
    assert over <= 0, f'the link dialog scrolls sideways on a phone: {over}'
    capture(phone, 'menu-dishes-link-390.png')
    phone.close()
    browser.close()
    assert not errors, errors
print('menu dishes ui: ok')
