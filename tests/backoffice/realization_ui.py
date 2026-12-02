"""«Акт реализации» (owner 02.12.2026, stage 3) in the real back office (Chromium).

See realization-browser.test.mjs. The manager: the tab inside «Номенклатура» next to «Меню и
блюда», the day of sales chosen, the summary, the goods written off by the cards (nested
заготовки down to goods), the cola without a dish under «Не будет списано», the CSV, an empty
day, and the same act on a phone. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty.
Synthetic data.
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

    def open_act(page, day):
        page.get_by_test_id('nomenclature-mode-realization').click()
        expect(page.get_by_test_id('realization')).to_be_visible()
        page.get_by_test_id('realization-date').fill(day)
        expect(page.get_by_test_id('realization-summary')).to_contain_text(
            f'Продажи {day[8:10]}.{day[5:7]}.{day[0:4]}')

    def no_long_dashes(page):
        text = page.locator('main').inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes on the page'

    manager = session(config['manager'])
    expect(manager.get_by_test_id('nomenclature-mode-menu')).to_be_visible()
    open_act(manager, '2026-12-01')
    summary = manager.get_by_test_id('realization-summary')
    expect(summary).to_contain_text('заказов 1')
    expect(summary).to_contain_text('Зал, приложение, киоск')
    expect(summary).to_contain_text('не списывается 1')
    expect(summary).to_contain_text('661,24')
    expect(summary).to_contain_text('неполная')
    unlinked = manager.get_by_test_id('realization-unlinked')
    expect(unlinked).to_contain_text('Синтетическая кола')
    expect(unlinked).to_contain_text('нет блюда в «Меню и блюда»')
    goods = manager.get_by_test_id('realization-goods')
    # 2 burgers: 0.12 kg of the marinated fillet each (1 kg fillet + 0.01 kg salt), 0.015 l oil
    # each, and 2 sauces of 0.03 l oil.
    expect(goods).to_contain_text('0,24 кг')
    expect(goods).to_contain_text('0,0024 кг')
    expect(goods).to_contain_text('0,09 л')
    expect(goods).to_contain_text('2 шт')
    positions = manager.get_by_test_id('realization-positions')
    expect(positions).to_contain_text('Синтетический соус (Синтетический бургер)')
    expect(positions).to_contain_text('Синтетический бургер · 00021')
    no_long_dashes(manager)
    capture(manager, 'realization-1440.png', True)

    with manager.expect_download() as info:
        manager.get_by_test_id('realization-csv').click()
    download = info.value
    assert download.suggested_filename == 'pickchick-realization-2026-12-01.csv', download.suggested_filename
    path = Path(config['downloads']) / download.suggested_filename
    download.save_as(str(path))
    csv = path.read_text(encoding='utf-8-sig')
    assert 'Акт реализации' in csv and 'С* Синтетическое филе' in csv, csv[:300]
    assert '0,24' in csv, csv

    # A day without sales: an empty act, not an error.
    manager.get_by_test_id('realization-date').fill('2026-11-30')
    expect(summary).to_contain_text('Продажи 30.11.2026')
    expect(manager.get_by_test_id('realization-goods')).to_contain_text('За этот день списывать нечего.')
    manager.close()

    phone = session(config['manager'], 390, 844)
    open_act(phone, '2026-12-01')
    expect(phone.get_by_test_id('realization-goods')).to_contain_text('0,24 кг')
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the act scrolls the page sideways on a phone: {width}'
    capture(phone, 'realization-390.png', True)
    phone.close()
    browser.close()
    assert not errors, errors
print('realization ui: ok')
