"""Бухгалтер-калькулятор (owner 28.11.2026) in the real back office (Chromium).

See calculator-browser.test.mjs. The manager: «Калькуляция» with the dish food cost from the
published menu, the semi-finished good per kilogram, the lines with the price source, the CSV and
the printed sheet; the count sheets (blind and with the book balance) as printed. The accountant:
«Калькуляция», the count buttons and a new ingredient. The shift manager: no «Калькуляция».
Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data only.
"""
import json
import sys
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
                                timezone_id='Asia/Almaty', locale='ru-RU', accept_downloads=True)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda d: d.accept())
        page.goto(config['url'] + '#stock')
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(credential).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        page.wait_for_function("() => !document.body.innerText.includes('Загружаем данные')")
        # Printing is checked on the sheet itself: the browser dialog is not opened.
        page.evaluate("window.print = () => { window.__printed = true; }")
        return page

    def capture(page, name, full=False):
        # A full-page shot from a scrolled page draws the sticky sidebar at the scroll offset.
        if full:
            page.evaluate('window.scrollTo(0, 0)')
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def nav(page, section):
        item = page.get_by_test_id('nav-' + section)
        if not item.is_visible():
            page.get_by_test_id('navigation-toggle').click()
        item.click()

    def tabs(page):
        return [t.strip() for t in page.locator('.inventory-tabs button').all_inner_texts()]

    def tab(page, name):
        page.locator('.inventory-tabs').get_by_role('button', name=name, exact=True).click()

    def download(page, test_id):
        with page.expect_download() as file:
            page.get_by_test_id(test_id).click()
        raw = Path(file.value.path()).read_bytes()
        assert raw.startswith(b'\xef\xbb\xbf'), 'CSV must start with a UTF-8 BOM'
        return raw.decode('utf-8-sig').split('\r\n')

    def printed(page, test_id, sheet, name):
        page.get_by_test_id(test_id).click()
        root = page.locator(f'.sp-print-root[data-testid="{sheet}"]')
        expect(root).to_have_count(1)
        page.emulate_media(media='print')
        capture(page, name, full=True)
        text = root.inner_text()
        page.emulate_media(media='screen')
        page.evaluate("document.documentElement.classList.remove('sp-printing');"
                      "document.querySelector('.sp-print-root')?.remove()")
        return text

    # -- the manager ------------------------------------------------------------------------------
    page = session(config['manager'])
    nav(page, 'stock')
    labels = tabs(page)
    assert labels.index('Калькуляция') == labels.index('Техкарты') + 1, labels
    tab(page, 'Калькуляция')
    card = page.get_by_test_id('stock-costing')
    summary = page.get_by_test_id('stock-costing-summary')
    expect(summary).to_contain_text('Блюд: 1, заготовок: 1.')
    expect(summary).to_contain_text('Без цены хотя бы одного ингредиента: 2.')
    wings = card.locator('tbody tr', has_text='Блюдо')
    # 4 wings at 150 ₸ + 50 g of breading at 0,54 ₸ a gram (spices have no price).
    for text in ['Блюдо', '1 порц.', '627 ₸', '1 167 ₸', '53,7 %', '86,1 %']:
        expect(wings).to_contain_text(text)
    breading = card.locator('tbody tr', has_text='Заготовка')
    for text in ['Заготовка', '1 кг', '540 ₸ за 1 кг']:
        expect(breading).to_contain_text(text)
    expect(wings).to_contain_text('Синтетические специи')
    lines = page.locator(f'details.costing-lines[data-recipe="{config["wingsRecipe"]}"]')
    lines.locator('summary').click()
    expect(lines).to_contain_text('средняя себестоимость')
    expect(lines).to_contain_text('по техкарте заготовки')
    expect(lines).to_contain_text('600 ₸')
    expect(lines).to_contain_text('27 ₸')
    body = page.locator('body').inner_text()
    assert not any(d in body for d in LONG_DASHES), 'long dash on costing'
    assert 'тест' not in body.lower() and 'демо' not in body.lower(), 'test wording on costing'
    capture(page, 'costing-1440.png', full=True)
    lines.scroll_into_view_if_needed()
    capture(page, 'costing-scrolled-1440.png')
    rows = download(page, 'inventory-costing-csv')
    assert rows[0].startswith('"Техкарта";"Тип";"Выход"'), rows[0]
    assert any(r.startswith('"Синтетические крылья";"Блюдо";"1 порц.";"627,00";"627,00";"за порцию";"1167,00";"53,7 %";"86,1 %"')
               for r in rows), rows
    sheet = printed(page, 'inventory-costing-print', 'costing-sheet', 'costing-print.png')
    assert 'Калькуляция техкарт' in sheet and '53,7 %' in sheet, sheet
    page.get_by_role('searchbox').or_(page.get_by_label('Поиск техкарты')).first.fill('панир')
    expect(card.locator('tbody tr', has_text='Блюдо')).to_have_count(0)
    page.get_by_label('Поиск техкарты').fill('')

    # The count sheets: blind and with the book balance, by group, with the signatures.
    blind = printed(page, 'op-count-sheet', 'count-sheet', 'count-sheet-blind.png')
    assert 'бланк для пересчёта' in blind and 'Синтетическое крыло' in blind, blind
    assert 'По учёту' not in blind and 'Считал' in blind, blind
    book = printed(page, 'op-count-sheet-book', 'count-sheet', 'count-sheet-book.png')
    assert 'По учёту' in book and '100 шт' in book and '10 кг' in book, book
    page.close()

    # -- the phone -----------------------------------------------------------------------------------
    page = session(config['manager'], 390, 844)
    nav(page, 'stock')
    tab(page, 'Калькуляция')
    expect(page.get_by_test_id('stock-costing-summary')).to_be_visible()
    scroll = page.evaluate('document.documentElement.scrollWidth')
    assert scroll <= 390, scroll
    capture(page, 'costing-390.png', full=True)
    page.close()

    # -- the accountant: costing, the count, a new ingredient ---------------------------------------------
    page = session(config['accountant'])
    nav(page, 'stock')
    assert 'Калькуляция' in tabs(page), tabs(page)
    expect(page.get_by_test_id('op-count')).to_be_visible()
    expect(page.get_by_test_id('op-waste')).to_be_visible()
    expect(page.get_by_test_id('op-count-sheet')).to_be_visible()
    tab(page, 'Калькуляция')
    expect(page.get_by_test_id('stock-costing')).to_contain_text('53,7 %')
    capture(page, 'accountant-costing-1440.png')
    page.close()

    # -- the shift manager: counts, but no money ---------------------------------------------------------
    page = session(config['shift'])
    nav(page, 'stock')
    assert 'Калькуляция' not in tabs(page), tabs(page)
    expect(page.get_by_test_id('op-count-sheet')).to_be_visible()
    page.close()

    browser.close()
    assert not errors, errors
print('calculator ui ok')
