"""«Справочники кассы» (stage 4, owner 04.12.2026) in the real back office (Chromium).

See register-settings-browser.test.mjs: the built cabinet behind its operator proxy, the API
stubbed by the contract. The manager: the section right after «Касса», the starter set as in
iiko, the three tabs, a client check, one «Сохранить и отправить на кассу», the delivery line
(sent, applied on the cash desk, rejected by the point). The shift manager reads only. The same
page on a phone. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty. Synthetic data.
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


def point(result, reason=''):
    """The point server answers the last version (applied or rejected)."""
    url = f"{config['control']}/receipt?result={result}" + (f'&reason={reason}' if reason else '')
    urllib.request.urlopen(urllib.request.Request(url, method='POST'), timeout=10).read()


with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--lang=ru-RU'])
    errors = []

    def session(credential, width=1440, height=900):
        page = browser.new_page(viewport={'width': width, 'height': height}, device_scale_factor=1,
                                timezone_id='Asia/Almaty', locale='ru-RU')
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(config['url'] + '#register')
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(credential).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        expect(page.get_by_test_id('register-settings')).to_be_visible(timeout=15000)
        expect(page.get_by_test_id('rs-status')).to_be_visible(timeout=15000)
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

    def key(page, testid, k):
        return page.locator(f'[data-testid="{testid}"][data-key="{k}"]')

    # ---- The place in the menu and the starter set ------------------------------------
    manager = session(config['manager'])
    ids = manager.locator('.navigation .nav-item').evaluate_all('n => n.map(x => x.dataset.testid)')
    assert ids.index('nav-register') == ids.index('nav-pos') + 1, ids
    expect(manager.get_by_test_id('nav-register')).to_have_text('Справочники кассы')
    expect(manager.locator('h1')).to_have_text('Справочники кассы')
    status = manager.get_by_test_id('rs-status')
    expect(status).to_contain_text('Ещё не отправлялось на кассу: ниже стартовый набор, как в iiko.')
    publish = manager.get_by_test_id('rs-publish')
    expect(publish).to_be_enabled()
    expect(manager.get_by_test_id('rs-dirty')).to_contain_text('можно отправить как есть')
    staff_text(manager)

    # ---- Types of payment ---------------------------------------------------------------
    expect(manager.get_by_test_id('rs-pay-name')).to_have_count(8)
    key(manager, 'rs-pay-name', 'cash').fill('Наличка')
    key(manager, 'rs-up', 'kaspi_manual').click()
    expect(key(manager, 'rs-up', 'kaspi_manual')).to_be_focused()
    key(manager, 'rs-pay-enabled', 'marketing').click()
    expect(key(manager, 'rs-pay-enabled', 'marketing')).not_to_be_checked()
    expect(manager.get_by_test_id('rs-tab-payments')).to_have_text('Типы оплат •')
    order = manager.get_by_test_id('rs-pay-name').evaluate_all('n => n.map(x => x.dataset.key)')
    assert order[:3] == ['cash', 'kaspi_manual', 'kaspi_terminal'], order
    # The check: an empty name stops the send, with words.
    key(manager, 'rs-pay-name', 'aggregator_glovo').fill('  ')
    expect(manager.get_by_test_id('rs-problems')).to_contain_text('Тип оплаты «Glovo»: впишите название.')
    expect(publish).to_be_disabled()
    key(manager, 'rs-pay-name', 'aggregator_glovo').fill('Glovo')
    expect(manager.get_by_test_id('rs-problems')).to_be_hidden()
    expect(manager.get_by_test_id('rs-dirty')).to_contain_text('Есть неотправленные изменения: Типы оплат.')
    capture(manager, 'register-payments-1440.png', True)

    # ---- Removal reasons ----------------------------------------------------------------
    manager.get_by_test_id('rs-tab-reasons').click()
    expect(manager.get_by_test_id('rs-writeoff-hint')).to_contain_text('Удаление блюд со списанием')
    expect(manager.get_by_test_id('rs-writeoff-hint')).to_contain_text('кухня уже начала готовить')
    expect(manager.get_by_test_id('rs-reason-name')).to_have_count(6)
    expect(manager.get_by_test_id('rs-reason-remove')).to_have_count(0)
    manager.get_by_test_id('rs-reason-add').click()
    expect(manager.get_by_test_id('rs-reason-name')).to_have_count(7)
    new = manager.get_by_test_id('rs-reason-name').nth(6)
    expect(new).to_be_focused()
    expect(manager.get_by_test_id('rs-problems')).to_contain_text('Причина удаления № 7: впишите название.')
    expect(publish).to_be_disabled()
    new.fill('Пролил гость')
    new_key = new.get_attribute('data-key')
    key(manager, 'rs-reason-writeoff', new_key).click()
    expect(key(manager, 'rs-reason-writeoff', new_key)).to_be_checked()
    key(manager, 'rs-reason-active', 'other').click()
    expect(key(manager, 'rs-reason-active', 'other')).not_to_be_checked()
    expect(manager.get_by_test_id('rs-reason-remove')).to_have_count(1)
    expect(publish).to_be_enabled()
    capture(manager, 'register-reasons-1440.png', True)

    # ---- Cash in and out ---------------------------------------------------------------
    manager.get_by_test_id('rs-tab-cash').click()
    expect(manager.get_by_test_id('rs-cash-name')).to_have_count(4)
    # Never sent yet: the starter types may go.
    key(manager, 'rs-cash-remove', 'supplier_advance').click()
    expect(manager.get_by_test_id('rs-cash-name')).to_have_count(3)
    manager.get_by_test_id('rs-cash-add').click()
    cash = manager.get_by_test_id('rs-cash-name').nth(3)
    cash.fill('Размен')
    cash_key = cash.get_attribute('data-key')
    key(manager, 'rs-cash-direction', cash_key).select_option('in')
    key(manager, 'rs-cash-account', cash_key).fill('Размен денег')
    expect(manager.get_by_test_id('rs-dirty')).to_contain_text('Типы оплат, Причины удаления, Внесения и изъятия')
    staff_text(manager)
    capture(manager, 'register-cash-1440.png', True)

    # ---- One send ----------------------------------------------------------------------
    publish.click()
    expect(manager.get_by_test_id('rs-saved')).to_contain_text('Версия 1 сохранена и отправлена на кассу')
    expect(status).to_contain_text('Версия 1: отправлена - ждём сервер точки')
    expect(publish).to_be_disabled()
    expect(manager.get_by_test_id('rs-dirty')).to_contain_text('Изменений нет')
    # Sent: own types and reasons are only hidden from now on.
    expect(manager.get_by_test_id('rs-cash-remove')).to_have_count(0)
    manager.get_by_test_id('rs-tab-reasons').click()
    expect(manager.get_by_test_id('rs-reason-remove')).to_have_count(0)
    capture(manager, 'register-sent-1440.png')

    # The point applies it.
    point('applied')
    manager.get_by_test_id('rs-refresh').click()
    expect(status).to_contain_text('Версия 1: применена на кассе в ')
    expect(status).to_have_attribute('data-tone', 'good')
    capture(manager, 'register-applied-1440.png')

    # A version without any payment: a warning, sent, rejected by the point.
    manager.get_by_test_id('rs-tab-payments').click()
    for code in ['cash', 'kaspi_manual', 'kaspi_terminal', 'chocofood', 'aggregator_yandex_eda',
                 'aggregator_glovo', 'staff_meal']:
        key(manager, 'rs-pay-enabled', code).click()
    expect(manager.get_by_test_id('rs-warning')).to_contain_text('Не включён ни один тип оплаты')
    publish.click()
    expect(status).to_contain_text('Версия 2: отправлена - ждём сервер точки')
    point('rejected', 'NO_ENABLED_PAYMENT')
    manager.get_by_test_id('rs-refresh').click()
    expect(status).to_contain_text(
        'Версия 2: точка отклонила: на кассе включены продажи, а в версии не осталось ни одной включённой оплаты')
    expect(status).to_contain_text('На кассе осталась версия 1.')
    staff_text(manager)
    capture(manager, 'register-rejected-1440.png')
    manager.close()

    # ---- The shift manager reads ---------------------------------------------------------
    shift = session(config['shift'])
    expect(shift.get_by_test_id('rs-readonly')).to_contain_text('управляющий')
    expect(shift.get_by_test_id('rs-publish')).to_have_count(0)
    expect(shift.get_by_test_id('rs-reason-add')).to_have_count(0)
    expect(key(shift, 'rs-pay-name', 'cash')).to_be_disabled()
    shift.get_by_test_id('rs-tab-cash').click()
    expect(shift.get_by_test_id('rs-cash-add')).to_have_count(0)
    expect(key(shift, 'rs-cash-account', 'razmen')).to_be_disabled()
    staff_text(shift)
    shift.close()

    # ---- The phone -----------------------------------------------------------------------
    phone = session(config['manager'], 390, 844)
    for tab in ['payments', 'reasons', 'cash']:
        phone.get_by_test_id(f'rs-tab-{tab}').click()
        width = phone.evaluate('document.documentElement.scrollWidth')
        assert width <= 390, f'«{tab}» scrolls the page sideways on a phone: {width}'
        capture(phone, f'register-{tab}-390.png', True)
    phone.close()
    browser.close()
    assert not errors, errors
print('register settings ui: ok')
