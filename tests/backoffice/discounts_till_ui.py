"""«Скидки на кассе» (04.12) in the real back office (Chromium).

See discounts-till-browser.test.mjs: the built cabinet behind its operator proxy, the API stubbed
by the contract of cloud 093. The manager: the editor with three kinds, «Название в чеке» and
«Минимальная сумма заказа» with checks in words; the «На кассе» line of each active discount
(no register settings version yet, waiting, delivered, applied, a new version after a change);
the read-only tab «Скидки» of «Справочники кассы»; a server before cloud 093 without discounts in
the read; the phone. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
"""
import json
import sys
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

config = json.loads(Path(sys.argv[1]).read_text())
output = Path(config['output'])
output.mkdir(parents=True, exist_ok=True)
LONG_DASHES = ('—', '–')


def control(path):
    """The point server answers the last version, or the cloud plays its older release."""
    request = urllib.request.Request(f"{config['control']}/{path}", method='POST')
    urllib.request.urlopen(request, timeout=10).read()


with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--lang=ru-RU'])
    errors = []

    def session(width=1440, height=900, hash_='#discounts'):
        page = browser.new_page(viewport={'width': width, 'height': height}, device_scale_factor=1,
                                timezone_id='Asia/Almaty', locale='ru-RU')
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda d: d.accept())
        page.goto(config['url'] + hash_)
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(config['manager']).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        return page

    def capture(page, name, full=False):
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def staff_text(page):
        text = page.locator('main').inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes on the page'
        assert 'тест' not in text.lower(), 'the word «тест» on a staff screen'
        assert 'test' not in text.lower(), 'the word «test» on a staff screen'

    def dialog(page):
        return page.locator('dialog.op-dialog[open]')

    def row(page, name):
        return page.get_by_test_id('dc-table').locator('tbody tr', has_text=name)

    def till(page, name):
        return row(page, name).get_by_test_id('dc-till')

    def refresh(page):
        page.get_by_test_id('dc-refresh').click()
        expect(page.get_by_test_id('dc-refresh')).to_be_enabled()

    def switch_on(page, name, text=None):
        row(page, name).get_by_test_id('dc-to-active').click()
        d = dialog(page)
        if text:
            expect(d).to_contain_text(text)
        d.get_by_test_id('dc-state-confirm').click()
        expect(dialog(page)).to_have_count(0)

    # ---- The editor: three kinds, the name on the receipt, the minimum order ------------
    page = session()
    expect(page.get_by_test_id('discounts')).to_be_visible(timeout=15000)
    expect(page.get_by_test_id('dc-banner')).to_contain_text(
        'Включённая скидка уходит на кассу вместе со справочниками кассы.')
    page.get_by_test_id('dc-new').click()
    d = dialog(page)
    kinds = d.get_by_test_id('dc-kind').locator('option').all_inner_texts()
    assert kinds == ['Процент', 'Сумма', 'Сумму вводит кассир'], kinds
    expect(d).to_contain_text('Как в iiko: название в пречеке')
    d.get_by_test_id('dc-kind').select_option('open_amount')
    expect(d.get_by_test_id('dc-value')).to_have_count(0)
    expect(d.get_by_test_id('dc-open-note')).to_have_text('Сумму скидки кассир введёт при оплате.')
    d.get_by_test_id('dc-name').fill('FreedomSR')
    d.get_by_test_id('dc-receipt-name').fill('Скидка кассира')
    d.get_by_test_id('dc-min-order').fill('1500,50')
    d.get_by_test_id('dc-save').click()
    expect(d.locator('.op-form-error')).to_contain_text(
        'Минимальная сумма заказа - целое число тенге')
    d.get_by_test_id('dc-min-order').fill('5 000')
    staff_text(page)
    capture(page, 'editor-open-amount-1440.png')
    d.get_by_test_id('dc-save').click()
    expect(dialog(page)).to_have_count(0)
    r = row(page, 'FreedomSR')
    expect(r.get_by_test_id('dc-value-text')).to_have_text('Сумму вводит кассир')
    expect(r.get_by_test_id('dc-receipt')).to_have_text('В чеке: Скидка кассира')
    expect(r).to_contain_text('Заказ от 5 000 ₸, PIN начальника смены')
    # A draft has no «На кассе» line.
    expect(till(page, 'FreedomSR')).to_have_count(0)

    # A fixed amount in whole tenge, only for the app: it never goes to the cash desk.
    page.get_by_test_id('dc-new').click()
    d = dialog(page)
    d.get_by_test_id('dc-name').fill('Только приложение')
    d.get_by_test_id('dc-kind').select_option('amount')
    d.get_by_test_id('dc-value').fill('500,50')
    d.get_by_test_id('dc-channel-hall').uncheck()
    d.get_by_test_id('dc-channel-mobile').check()
    d.get_by_test_id('dc-save').click()
    expect(d.locator('.op-form-error')).to_contain_text(
        'Сумма скидки - целое число тенге, больше 0 и не больше 1 000 000 ₸.')
    d.get_by_test_id('dc-value').fill('500')
    d.get_by_test_id('dc-save').click()
    expect(dialog(page)).to_have_count(0)
    expect(row(page, 'Только приложение').get_by_test_id('dc-value-text')).to_have_text('500 ₸')

    # ---- «На кассе»: no register settings version yet -----------------------------------
    switch_on(page, 'FreedomSR', 'уйдёт на кассу со справочниками кассы')
    expect(till(page, 'FreedomSR')).to_have_text('Сначала опубликуйте справочники кассы')
    switch_on(page, 'Только приложение')
    expect(till(page, 'Только приложение')).to_have_text(
        'На кассе не действует: нет канала Зал, Яндекс Еда, Glovo или Wolt')
    staff_text(page)
    capture(page, 'till-no-version-1440.png')

    # ---- The first version of «Справочники кассы» carries the active discount ------------
    page.get_by_test_id('nav-register').click()
    expect(page.get_by_test_id('register-settings')).to_be_visible()
    expect(page.get_by_test_id('rs-status')).to_be_visible(timeout=15000)
    page.get_by_test_id('rs-tab-discounts').click()
    expect(page.get_by_test_id('rs-discounts')).to_contain_text(
        'Справочники ещё не отправлялись на кассу')
    expect(page.get_by_test_id('rs-publish')).to_have_count(0)
    page.get_by_test_id('rs-tab-payments').click()
    page.get_by_test_id('rs-publish').click()
    expect(page.get_by_test_id('rs-status')).to_contain_text('Версия 1: отправлена')
    page.get_by_test_id('rs-tab-discounts').click()
    expect(page.get_by_test_id('rs-tab-discounts')).to_have_attribute('aria-pressed', 'true')
    expect(page.get_by_test_id('rs-discounts-hint')).to_contain_text('Их меняют в разделе «Скидки»')
    lines = page.get_by_test_id('rs-discounts').locator('tbody tr')
    expect(lines).to_have_count(1)
    cells = [c.strip() for c in lines.nth(0).locator('td').all_inner_texts()]
    assert cells == ['FreedomSR', 'Скидка кассира', 'Сумму вводит кассир, заказ от 5 000 ₸',
                     'Всё меню', 'Зал', 'Нужен', 'Нельзя'], cells
    staff_text(page)
    capture(page, 'register-discounts-1440.png', True)

    # Back to «Скидки»: waits, delivered, applied.
    page.get_by_test_id('nav-discounts').click()
    refresh(page)
    expect(till(page, 'FreedomSR')).to_have_text('На кассе: ждёт отправки')
    expect(till(page, 'FreedomSR')).to_have_attribute('data-state', 'waiting')
    control('receipt?result=delivered')
    refresh(page)
    expect(till(page, 'FreedomSR')).to_have_text(
        'На кассе: доставлена на точку, версия 1, ждём применения')
    control('receipt?result=applied')
    refresh(page)
    expect(till(page, 'FreedomSR')).to_have_text('На кассе: применена, версия 1')
    expect(till(page, 'FreedomSR')).to_have_attribute('data-state', 'applied')
    capture(page, 'till-applied-1440.png')

    # An edit returns it to draft (the cloud makes a version without it); on again: a new
    # version with the new revision waits until the point applies it.
    row(page, 'FreedomSR').get_by_test_id('dc-edit').click()
    d = dialog(page)
    expect(d.get_by_test_id('dc-kind')).to_have_value('open_amount')
    expect(d.get_by_test_id('dc-receipt-name')).to_have_value('Скидка кассира')
    expect(d.get_by_test_id('dc-min-order')).to_have_value('5000')
    d.get_by_test_id('dc-min-order').fill('7000')
    d.get_by_test_id('dc-save').click()
    expect(dialog(page)).to_have_count(0)
    expect(till(page, 'FreedomSR')).to_have_count(0)
    switch_on(page, 'FreedomSR')
    expect(till(page, 'FreedomSR')).to_have_text('На кассе: ждёт отправки')
    control('receipt?result=applied')
    refresh(page)
    expect(till(page, 'FreedomSR')).to_have_text('На кассе: применена, версия 3')
    staff_text(page)

    # ---- A server before cloud 093: no discounts in the read, the page still works -------
    control('legacy?on=1')
    refresh(page)
    expect(till(page, 'FreedomSR')).to_have_text('На кассе: ждёт отправки')
    page.get_by_test_id('nav-register').click()
    page.get_by_test_id('rs-refresh').click()
    expect(page.get_by_test_id('rs-status')).to_contain_text('Версия 3')
    page.get_by_test_id('rs-tab-discounts').click()
    expect(page.get_by_test_id('rs-discounts')).to_contain_text('В версии 3 скидок нет.')
    control('legacy?on=0')
    page.close()

    # ---- The phone: the list and the tab as cards, no sideways scroll ---------------------
    phone = session(390, 844)
    expect(till(phone, 'FreedomSR')).to_have_text('На кассе: применена, версия 3', timeout=15000)
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'«Скидки» scroll sideways on a phone: {width}'
    capture(phone, 'till-390.png', True)
    phone.get_by_test_id('dc-new').click()
    d = dialog(phone)
    d.get_by_test_id('dc-kind').select_option('open_amount')
    box = d.bounding_box()
    assert box['x'] >= 0 and box['x'] + box['width'] <= 390, box
    capture(phone, 'editor-open-amount-390.png')
    d.get_by_test_id('dc-close').click()
    phone.close()
    phone = session(390, 844, '#register')
    expect(phone.get_by_test_id('rs-status')).to_be_visible(timeout=15000)
    phone.get_by_test_id('rs-tab-discounts').click()
    expect(phone.get_by_test_id('rs-discounts').locator('tbody tr')).to_have_count(1)
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'tab «Скидки» scrolls sideways on a phone: {width}'
    staff_text(phone)
    capture(phone, 'register-discounts-390.png', True)
    phone.close()
    browser.close()
    assert not errors, errors
print('discounts on the till ui: ok')
