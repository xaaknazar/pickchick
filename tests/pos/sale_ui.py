"""Paid cashier screens (cutover 19.11) against a synthetic edge: KS8, payments, approvals."""
import json
import re
import sys
from pathlib import Path
from urllib.request import urlopen
from playwright.sync_api import expect, sync_playwright
from touch_layout import audit_touch_layout

fixture = json.loads(Path(sys.argv[1]).read_text())
url = fixture['url']
output = Path(fixture['output'])


def button(page, name, exact=True):
    return page.get_by_role('button', name=name, exact=exact)


def keys(page, scope, digits):
    for digit in digits:
        page.locator(scope).get_by_role('button', name=digit, exact=True).click()


def capture(page, name):
    page.evaluate('async () => { await document.fonts.ready; }')
    page.screenshot(path=str(output / name))


PAID_LOCK = 'Вход по личному PIN · Pick Chick POS 0.5.0'
TEST_LOCK = 'Вход по личному PIN · Pick Chick POS 0.5.0'
HINT = "() => localStorage.getItem('pickchick.pos.desk-mode.v1')"
DESK_HINT = "() => localStorage.getItem('pickchick.pos.desk-number.v1')"
DESK_NUMBER = re.compile('[Кк]асса [0-9]')


def on_screen(page, item, where):
    """The whole element is inside the viewport (no cut desk number at 1366 px)."""
    box = item.bounding_box()
    size = page.viewport_size
    assert box and box['x'] >= 0 and box['y'] >= 0, (where, box)
    assert box['x'] + box['width'] <= size['width'] and box['y'] + box['height'] <= size['height'], (where, box, size)
    assert item.evaluate('(e) => e.scrollWidth <= e.clientWidth'), (where, 'text cut')


def paid_lock(page):
    """CR client-5: the lock screen of a desk that sells: no desk number, no TEST, real version."""
    expect(page.locator('.pin-connection')).to_have_text(PAID_LOCK)
    expect(page.get_by_text(re.compile('Касса 1|TEST'))).to_have_count(0)


def no_long_dashes(page):
    text = page.locator('[data-pos]').inner_text()
    assert '\u2014' not in text and '\u2013' not in text, 'long dash in cashier text'


# Today's test-mode texts (the synthetic names here say "\u0422\u0435\u0441\u0442\u043e\u0432\u043e\u0435 \u043a\u043e\u043c\u0431\u043e", so no plain "\u0442\u0435\u0441\u0442").
TEST_TEXTS = re.compile(
    '\u041a\u0410\u0421\u0421\u0410 \u00b7 \u0422\u0415\u0421\u0422|\u043a\u0430\u0441\u0441\u0430 1|\u00b7 TEST|\u0422\u0435\u0441\u0442 \u0431\u0435\u0437 \u043e\u043f\u043b\u0430\u0442\u044b|\u0442\u0435\u0441\u0442\u043e\u0432\u044b\u0445 \u0437\u0430\u043a\u0430\u0437\u043e\u0432|\u0422\u0435\u0441\u0442\u043e\u0432\u044b\u0435 \u0437\u0430\u043a\u0430\u0437\u044b|\u0442\u0435\u0441\u0442\u043e\u0432\u044b\u0439 \u0437\u0430\u043a\u0430\u0437'
    '|\u0422\u0435\u0441\u0442\u043e\u0432\u0430\u044f \u0441\u043c\u0435\u043d\u0430|\u0442\u0435\u0441\u0442\u043e\u0432\u043e\u043c \u0440\u0435\u0436\u0438\u043c\u0435|\u0414\u043b\u044f \u0442\u0435\u0441\u0442\u0430|\u041d\u0430\u0447\u0430\u043b\u044c\u043d\u044b\u0439 \u043e\u0441\u0442\u0430\u0442\u043e\u043a \u00b7 \u0442\u0435\u0441\u0442|\u0422\u0435\u0441\u0442\u043e\u0432\u044b\u0439 \u0440\u0435\u0436\u0438\u043c'
    '|\u0422\u0435\u0441\u0442 \u00b7 \u0431\u0435\u0437 \u043e\u043f\u043b\u0430\u0442\u044b|\u041e\u043f\u043b\u0430\u0442\u0430 \u043d\u0435 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0430|\u0431\u0435\u0437 \u043e\u043f\u043b\u0430\u0442\u044b [0-9]', re.I)


def no_test_text(page, where):
    found = TEST_TEXTS.findall(page.locator('[data-pos]').inner_text())
    assert not found, (where, found)


def toast(page, text):
    expect(page.locator('.pos-toast')).to_have_text(text)


def bar_fits(page, where):
    """Review 07.11 R5: with five tabs the staff chip and \u00ab\u0411\u043b\u043e\u043a\u0438\u0440\u043e\u0432\u0430\u0442\u044c\u00bb stay on the screen."""
    nav = page.locator('.bottom-nav')
    expect(nav.get_by_role('button', name=re.compile('\u0427\u0415\u041a\u0418 WEBKASSA'))).to_be_visible()
    width = page.viewport_size['width']
    for name, item in (('lock', button(page, '\u0411\u043b\u043e\u043a\u0438\u0440\u043e\u0432\u0430\u0442\u044c')), ('staff chip', nav.locator('.nav-info > div:not(.lock-action)'))):
        box = item.bounding_box()
        assert box and box['x'] >= 0 and box['x'] + box['width'] <= width, (where, name, box, width)
    assert nav.evaluate('(e) => e.scrollWidth <= e.clientWidth'), (where, 'bottom bar scrolls')


with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1920, 'height': 1080}, reduced_motion='reduce', has_touch=True)
    external = []

    def lan_only(route):
        if route.request.url.startswith(url + '/'):
            route.continue_()
        else:
            external.append(route.request.url)
            route.abort()

    context.route('**/*', lan_only)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    try:
        page.goto(url)
        # A desk never told by its edge (no session yet): today's lock texts until the first login.
        expect(page.locator('.pin-connection')).to_have_text(TEST_LOCK)
        assert page.evaluate(HINT) is None
        for digit in '1357':
            button(page, digit).click()
        tile = page.get_by_role('button', name=re.compile('Тестовое комбо'))
        expect(tile).to_be_visible()
        # CR client-5: a desk that sells names no test mode and no wrong desk number. This edge
        # does not number its desks yet (pos/config without desk_number, an edge 026).
        expect(page.get_by_text('Кассир', exact=True).first).to_be_visible()
        expect(page.get_by_text(DESK_NUMBER)).to_have_count(0)
        assert page.evaluate(HINT) == 'pos_sale'
        assert page.evaluate(DESK_HINT) is None
        button(page, 'Промокод').click()
        expect(page.locator('.pos-toast')).to_have_text('Эта функция пока не подключена.')

        # KS8: no default service mode, the pay button names what is missing. A hall order shows no
        # channel tabs (owner 04.12.2026 «как в iiko»): Яндекс Еда and Glovo are payment tiles.
        expect(page.get_by_test_id('sale-channels')).to_have_count(0)
        tile.click()
        choose = button(page, 'Выберите: в зале или с собой')
        expect(choose).to_be_visible()
        choose.click()
        expect(page.locator('.pos-toast')).to_have_text('Выберите: в зале или с собой')
        expect(page.get_by_text('Повторите заказ гостю')).to_have_count(0)
        button(page, re.compile('^В ЗАЛЕ'), exact=False).click()
        capture(page, 'sale-order-1920.png')
        # 23.11: the line just added is selected, so «−» works without tapping the line first.
        tools = page.locator('.cart-tools')
        page.locator('.product-card', has_text='Тестовое комбо').click()
        expect(button(page, 'К ОПЛАТЕ · 6 980 ₸')).to_be_visible()
        tools.get_by_role('button', name='−', exact=True).click()
        button(page, 'К ОПЛАТЕ · 3 490 ₸').click()

        # Repeat the order to the guest before payment.
        review = page.locator('.sale-review')
        expect(review.get_by_text('Повторите заказ гостю')).to_be_visible()
        expect(page.get_by_test_id('sale-review-type')).to_have_text('В ЗАЛЕ')
        expect(page.get_by_test_id('sale-review-total')).to_have_text('3 490 ₸')
        no_long_dashes(page)
        audit_touch_layout(page, output, 'sale-review', '.sale-review')
        button(page, 'Гость подтвердил - к оплате').click()

        # Cash with tendered amount and change.
        pay = page.locator('.sale-pay')
        expect(pay).to_be_visible()
        expect(pay.locator('.sale-hint')).to_have_text('Выберите способ оплаты')
        expect(page.get_by_test_id('sale-pay-confirm')).to_have_attribute('aria-disabled', 'true')
        for label in ('НАЛИЧНЫЕ', 'KASPI ТЕРМИНАЛ', 'KASPI ВРУЧНУЮ', 'СМЕШАННАЯ', 'CHOCOFOOD', 'ПИТАНИЕ СОТРУДНИКА', 'МАРКЕТИНГ',
                      'ЯНДЕКС ЕДА', 'GLOVO'):
            expect(pay.get_by_role('button', name=re.compile(label))).to_be_visible()
        pay.get_by_role('button', name=re.compile('НАЛИЧНЫЕ')).click()
        keys(page, '.sale-pay .sale-keys', '5000')
        expect(page.get_by_test_id('sale-change')).to_have_text('1 510 ₸')
        audit_touch_layout(page, output, 'sale-pay-cash', '.sale-pay')
        for width, height in ((1366, 768), (1024, 600)):
            page.set_viewport_size({'width': width, 'height': height})
            capture(page, f'sale-pay-cash-{width}.png')
        page.set_viewport_size({'width': 1920, 'height': 1080})
        button(page, 'Принять 5 000 ₸ · сдача 1 510 ₸').click()

        # Done: number, pickup place, change and the Webkassa receipt number.
        expect(page.get_by_test_id('sale-done-number')).to_have_text('№27')
        expect(page.get_by_test_id('sale-done-pickup')).to_have_text('Забрать на выдаче')
        expect(page.get_by_test_id('sale-done-change')).to_have_text('Сдача 1 510 ₸')
        audit_touch_layout(page, output, 'sale-done', '.sale-done')
        # The browser cashier has no printer bridge: the ticket is not printed, the sale stands.
        page.get_by_test_id('sale-done-print').click()
        expect(page.locator('.pos-toast')).to_have_text('Печать не настроена')
        page.get_by_test_id('sale-receipt').click()
        entry = page.locator('.sale-entry')
        for key in 'TEST-WK-1':
            entry.get_by_role('button', name=key, exact=True).click()
        expect(page.get_by_test_id('sale-entry-value')).to_have_text('TEST-WK-1')
        audit_touch_layout(page, output, 'sale-entry', '.sale-entry')
        entry.get_by_role('button', name='Готово', exact=True).click()
        button(page, 'Сохранить').click()
        expect(page.get_by_test_id('sale-fiscal-note')).to_have_text('Чек Webkassa №TEST-WK-1 сохранён')
        capture(page, 'sale-done-1920.png')
        button(page, 'Новый заказ').click()

        # Aggregator from the payment screen: its number, channel price, takeaway, delivery pickup.
        tile.click()
        button(page, re.compile('^С СОБОЙ'), exact=False).click()
        button(page, 'К ОПЛАТЕ · 3 490 ₸').click()
        button(page, 'Гость подтвердил - к оплате').click()
        pay = page.locator('.sale-pay')
        pay.get_by_role('button', name=re.compile('ЯНДЕКС ЕДА')).click()
        entry = page.locator('.sale-entry')
        expect(entry.get_by_text('Номер заказа Яндекс Еды', exact=True)).to_be_visible()
        for key in 'YA-123':
            entry.get_by_role('button', name=key, exact=True).click()
        entry.get_by_role('button', name='Готово', exact=True).click()
        expect(page.get_by_test_id('sale-review-type')).to_have_text('ДОСТАВКА · ЯНДЕКС ЕДА №YA-123')
        expect(page.get_by_test_id('sale-review-total')).to_have_text('3 590 ₸')
        button(page, 'Гость подтвердил - к оплате').click()
        expect(page.get_by_test_id('sale-aggregator-note')).to_have_text(
            'Заказ оплачен в Яндекс Еде №YA-123 - деньги придут от агрегатора.')
        button(page, 'Провести заказ Яндекс Еды').click()
        expect(page.get_by_test_id('sale-done-pickup')).to_have_text('Выдача доставки · Яндекс Еда №YA-123')
        expect(page.get_by_test_id('sale-fiscal-note')).to_have_text('Чек Webkassa для этого способа оплаты не нужен')
        button(page, 'Новый заказ').click()

        # Staff meal: beneficiary and the shift manager PIN in its own modal.
        tile.click()
        button(page, re.compile('^С СОБОЙ'), exact=False).click()
        button(page, 'К ОПЛАТЕ · 3 490 ₸').click()
        button(page, 'Гость подтвердил - к оплате').click()
        page.locator('.sale-pay').get_by_role('button', name=re.compile('ПИТАНИЕ СОТРУДНИКА')).click()
        page.locator('.sale-pay').get_by_role('button', name=re.compile('^Кому')).click()
        entry = page.locator('.sale-entry')
        for key in 'АЙГЕРИМ':
            entry.get_by_role('button', name=key, exact=True).click()
        expect(page.get_by_test_id('sale-entry-value')).to_have_text('Айгерим')
        entry.get_by_role('button', name='Готово', exact=True).click()
        page.get_by_test_id('sale-approval').click()
        pin = page.locator('.sale-pin')
        expect(pin.get_by_text('Питание сотрудника · 3 490 ₸')).to_be_visible()
        audit_touch_layout(page, output, 'sale-pin', '.sale-pin')
        keys(page, '.sale-pin', '1111')
        expect(pin.get_by_text('Неверный PIN или нет прав начальника смены')).to_be_visible()
        keys(page, '.sale-pin', '2468')
        expect(pin).to_have_count(0)
        expect(page.get_by_test_id('sale-approval')).to_contain_text('Подтвердил: Тестовый начальник')
        no_long_dashes(page)
        button(page, 'Провести питание сотрудника').click()
        expect(page.get_by_test_id('sale-done-number')).to_have_text('№29')
        button(page, 'Новый заказ').click()

        # An edge without pos/config (404): today's unpaid cashier, exactly as before.
        urlopen(fixture['control'] + '/legacy').read()
        page.reload()
        tile = page.get_by_role('button', name=re.compile('Тестовое комбо'))
        expect(tile).to_be_visible()
        expect(page.get_by_test_id('sale-channels')).to_have_count(0)
        tile.click()
        button(page, 'НА КУХНЮ · 3 490 ₸').click()
        expect(page.locator('[data-screen-label="D Оплата"]')).to_be_visible()
        expect(page.locator('.payment-modal')).to_contain_text('ПЕРЕДАЧА ЗАКАЗА')
        expect(button(page, 'ПЕРЕДАТЬ БЕЗ ОПЛАТЫ')).to_be_visible()
        expect(page.locator('.sale-pay')).to_have_count(0)
        # The edge said 404: today's texts again, and the lock screen will show them too.
        expect(page.get_by_text('Кассир · касса 1', exact=True).first).to_be_visible()
        assert page.evaluate(HINT) == 'unpaid'
        capture(page, 'legacy-pay-1920.png')
        expect(page.locator('.bottom-nav').get_by_role('button', name=re.compile('ЧЕКИ WEBKASSA'))).to_have_count(0)
        # Today's cashier passes it to the kitchen without payment (№30, an unpaid row later).
        button(page, 'ПЕРЕДАТЬ БЕЗ ОПЛАТЫ').click()
        expect(page.locator('.success-modal')).to_be_visible()
        button(page, re.compile('^Следующий заказ'), exact=False).click()
        expect(page.locator('.success-modal')).to_have_count(0)

        # Review 07.11 R1: the edge sells again (GET ordering pos_sale), but the session's first
        # pos/config read fails (503). The desk last heard "unpaid", yet no screen says test,
        # nothing is passed without payment, and pos/config is asked again at each refresh.
        reads = json.loads(urlopen(fixture['control'] + '/config-fail').read())['configReads']
        urlopen(fixture['control'] + '/paid').read()
        page.reload()
        tile = page.get_by_role('button', name=re.compile('Тестовое комбо'))
        expect(tile).to_be_visible()
        nav = page.locator('.bottom-nav')
        expect(page.get_by_text(re.compile('касса 1', re.I))).to_have_count(0)
        expect(page.get_by_test_id('sale-channels')).to_have_count(0)
        assert page.evaluate(HINT) == 'unpaid', 'a failed read is no answer'
        button(page, 'Промокод').click()
        toast(page, 'Эта функция пока не подключена.')
        tile.click()
        button(page, 'К ОПЛАТЕ · 3 490 ₸').click()
        toast(page, 'Касса получает настройки оплаты - повторите через полминуты.')
        expect(page.locator('[data-screen-label="D Оплата"]')).to_have_count(0)
        no_test_text(page, 'order screen, pos/config 503')
        nav.get_by_role('button', name=re.compile('^ЗАКАЗЫ')).click()
        waiting_row = page.locator('.order-table-row', has=page.get_by_text('27', exact=True))
        expect(waiting_row).to_contain_text('КАССА')
        expect(waiting_row).not_to_contain_text('без чека')
        unpaid_row = page.locator('.order-table-row', has=page.get_by_text('30', exact=True))
        expect(unpaid_row).to_contain_text('Без оплаты')
        expect(unpaid_row).to_contain_text('без чека')
        no_test_text(page, 'orders, pos/config 503')
        waiting_row.get_by_role('button', name='Чек', exact=True).click()
        toast(page, 'Касса получает настройки оплаты - повторите через полминуты.')
        capture(page, 'awaiting-orders-1920.png')
        nav.get_by_role('button', name=re.compile('^СМЕНА')).click()
        expect(page.get_by_text('Отчёт смены загружается')).to_be_visible()
        no_test_text(page, 'shift tab, pos/config 503')
        button(page, 'Закрыть смену').click()
        toast(page, 'Касса получает настройки оплаты - повторите через полминуты.')
        expect(page.locator('.close-shift-modal')).to_have_count(0)
        # pos/config is asked again at each refresh (3 s), not after the 30 s poll.
        for _ in range(20):
            if json.loads(urlopen(fixture['control'] + '/count').read())['configReads'] >= reads + 2:
                break
            page.wait_for_timeout(500)
        else:
            raise AssertionError('pos/config was not asked again within 10 s')
        # The edge answers again, and now numbers this desk (edge 028, CR pos-7): the next
        # refresh turns the desk paid, «касса 2» in the header in today's wording.
        urlopen(fixture['control'] + '/desk-2').read()
        urlopen(fixture['control'] + '/config-ok').read()
        nav.get_by_role('button', name=re.compile('^ЗАКАЗ$')).click()
        chip = nav.locator('.nav-info > div:not(.lock-action)')
        expect(chip).to_contain_text('Кассир · касса 2', timeout=10000)
        assert page.evaluate(HINT) == 'pos_sale'
        assert page.evaluate(DESK_HINT) == '2'

        # Part B on an edge that sells again: refund, void, Webkassa tab, X report, closing.

        def open_order(number):
            nav.get_by_role('button', name=re.compile('^ЗАКАЗЫ')).click()
            row = page.locator('.order-table-row', has=page.get_by_text(number, exact=True))
            row.get_by_role('button', name='Открыть').click()
            expect(page.get_by_test_id('ops-card-title')).to_have_text('Заказ №' + number)

        # CR client-5: each paid row says its Webkassa sale receipt as the X report counts it,
        # read again after the reload; «Чек» of a punched or not needed receipt prints the
        # order ticket.
        nav.get_by_role('button', name=re.compile('^ЗАКАЗЫ')).click()
        def order_row(number):
            return page.locator('.order-table-row', has=page.get_by_text(number, exact=True))
        def receipt_state(number):
            return order_row(number).get_by_text(re.compile('^(оформлен|не оформлен|не нужен)$'))
        expect(receipt_state('27')).to_have_text('оформлен', timeout=10000)
        expect(receipt_state('28')).to_have_text('не нужен', timeout=10000)
        expect(receipt_state('29')).to_have_text('не нужен', timeout=10000)
        for width, height in ((1920, 1080), (1366, 768)):
            page.set_viewport_size({'width': width, 'height': height})
            for number in ('27', '28', '29'):
                # The whole state is readable in the ОПЛАТА · ККМ column: never cut.
                assert receipt_state(number).evaluate('(e) => e.scrollWidth <= e.clientWidth'), (number, width)
            bar_fits(page, f'orders {width}')
            expect(chip.get_by_text('Кассир · касса 2', exact=True)).to_be_visible()
            on_screen(page, chip, f'header chip {width}')
        capture(page, 'orders-paid-1366.png')
        page.set_viewport_size({'width': 1920, 'height': 1080})
        for number in ('27', '28', '29'):
            expect(order_row(number)).not_to_contain_text('без чека')
            expect(order_row(number)).not_to_contain_text('ТЕСТ')
        # Review 07.11 R2: an order passed without payment before (№30, the 404 phase) on a
        # desk that sells: no "ТЕСТ", no receipt, and «Чек» says why.
        expect(order_row('30')).to_contain_text('КАССА')
        expect(order_row('30')).to_contain_text('Без оплаты')
        expect(order_row('30')).to_contain_text('без чека')
        no_test_text(page, 'orders, paid')
        order_row('30').get_by_role('button', name='Чек', exact=True).click()
        toast(page, 'Заказ передан без оплаты - чека нет.')
        capture(page, 'orders-paid-1920.png')
        order_row('28').get_by_role('button', name='Чек', exact=True).click()
        expect(page.get_by_test_id('ops-card-title')).to_have_text('Заказ №28')
        expect(page.locator('.pos-toast')).to_have_text('Печать не настроена')
        expect(page.get_by_test_id('ops-card-receipt').first).to_contain_text('Чек продажи · 3 590 ₸ · не нужен')
        page.locator('.ops-card .sale-actions').get_by_role('button', name='Закрыть', exact=True).click()

        # Refund of the cash order by its tender, with the shift manager PIN.
        open_order('27')
        card = page.locator('.ops-card')
        expect(page.get_by_test_id('ops-card-status')).to_contain_text('оплачен')
        card.get_by_role('button', name='Возврат', exact=True).click()
        card.get_by_role('button', name='Всё', exact=True).click()
        card.get_by_role('button', name='Качество блюда', exact=True).click()
        no_long_dashes(page)
        audit_touch_layout(page, output, 'ops-refund', '.ops-card')
        confirm = page.get_by_test_id('ops-confirm')
        expect(confirm).to_have_text('Вернуть 3 490 ₸ · PIN начальника смены')
        confirm.click()
        pin = page.locator('.sale-pin')
        expect(pin.get_by_text('Возврат по заказу №27 · 3 490 ₸')).to_be_visible()
        keys(page, '.sale-pin', '2468')
        expect(pin).to_have_count(0)
        expect(page.get_by_test_id('ops-card-refund')).to_contain_text('Возврат')
        expect(page.get_by_test_id('ops-card-refund')).to_contain_text('-3 490 ₸')
        expect(page.get_by_test_id('ops-card-receipt').nth(1)).to_contain_text('Чек возврата · 3 490 ₸ · не оформлен')
        expect(page.get_by_test_id('ops-card-note')).to_have_text('Деньги по заказу возвращены полностью.')
        capture(page, 'ops-card-refund-1920.png')
        card.locator('.sale-actions').get_by_role('button', name='Закрыть', exact=True).click()

        # Void of the aggregator order before the kitchen starts.
        open_order('28')
        card.get_by_role('button', name='Отменить заказ', exact=True).click()
        card.get_by_role('button', name='Агрегатор отменил', exact=True).click()
        confirm.click()
        keys(page, '.sale-pin', '2468')
        expect(pin).to_have_count(0)
        expect(page.get_by_test_id('ops-card-status')).to_contain_text('Отменён')
        card.locator('.sale-actions').get_by_role('button', name='Закрыть', exact=True).click()

        # The refund receipt in the Webkassa tab, recorded from the list.
        webkassa = nav.get_by_role('button', name=re.compile('ЧЕКИ WEBKASSA'))
        expect(webkassa).to_contain_text('1')
        webkassa.click()
        expect(page.get_by_test_id('ops-fiscal-title')).to_have_text('Не оформлено: 1 на 3 490 ₸')
        row = page.get_by_test_id('ops-fiscal-row')
        expect(row).to_contain_text('№27')
        expect(row).to_contain_text('Возврат')
        audit_touch_layout(page, output, 'ops-fiscal', '.ops-tab')
        capture(page, 'ops-fiscal-1920.png')
        row.get_by_role('button', name='Внести номер').click()
        entry = page.locator('.sale-entry')
        for key in 'TEST-WK-2':
            entry.get_by_role('button', name=key, exact=True).click()
        entry.get_by_role('button', name='Готово', exact=True).click()
        expect(page.get_by_test_id('ops-fiscal-title')).to_have_text('Все чеки оформлены')

        # Shift tab: real money and the X report; no printer is configured here.
        nav.get_by_role('button', name=re.compile('^СМЕНА')).click()
        expect(page.get_by_text('Чеки: вручную в Webkassa · не оформлено: 0')).to_be_visible()
        expect(page.get_by_text('Заказы без оплаты',exact=True)).to_have_count(0)
        button(page, 'X-отчёт · печать').click()
        expect(page.get_by_test_id('ops-report-title')).to_have_text('X-отчёт PickChick (не фискальный)')
        no_long_dashes(page)
        capture(page, 'ops-x-report-1920.png')
        page.locator('.ops-report').get_by_role('button', name='Печать', exact=True).click()
        expect(page.locator('.pos-toast')).to_have_text('Печать не настроена')
        page.locator('.ops-report').get_by_role('button', name='Закрыть', exact=True).click()

        # Closing: the shift manager signs in, counts the drawer, types the terminal total.
        button(page, 'Сменить кассира').click()
        for digit in '2468':
            button(page, digit).click()
        expect(nav).to_be_visible()
        nav.get_by_role('button', name=re.compile('^СМЕНА')).click()
        button(page, 'Закрыть смену').click()
        close = page.locator('.ops-close')
        step = page.get_by_test_id('ops-close-step')
        expect(step).to_have_text('1 · Сводка смены')
        audit_touch_layout(page, output, 'ops-close', '.ops-close')
        page.get_by_test_id('ops-close-next').click()
        expect(step).to_have_text('2 · Пересчитайте наличные')
        keys(page, '.ops-close .sale-keys', '20000')
        expect(page.get_by_test_id('ops-close-diff')).to_have_text('Расхождения нет')
        page.get_by_test_id('ops-close-next').click()
        expect(step).to_have_text('3 · Итог терминала Kaspi за смену')
        expect(page.get_by_test_id('ops-close-diff')).to_have_text('Совпадает с кассой')
        page.get_by_test_id('ops-close-next').click()
        expect(page.get_by_test_id('ops-close-note')).to_have_text('Все чеки Webkassa этой смены оформлены.')
        page.get_by_test_id('ops-close-next').click()
        expect(step).to_have_text('5 · Причина')
        page.get_by_test_id('ops-close-next').click()
        expect(page.get_by_test_id('ops-close-next')).to_have_text('Закрыть смену · PIN начальника смены')
        no_long_dashes(page)
        page.get_by_test_id('ops-close-next').click()
        keys(page, '.sale-pin', '2468')
        expect(page.get_by_test_id('ops-report-title')).to_have_text('Z-отчёт PickChick (не фискальный)')
        expect(page.get_by_test_id('ops-report-webkassa')).to_be_visible()
        expect(close).to_have_count(0)
        capture(page, 'ops-z-report-1920.png')
        page.get_by_role('button', name='Готово · закрыть кассу').click()
        expect(button(page, '1')).to_be_visible()
        paid_lock(page)
        lock_line = page.get_by_text(re.compile('^\\s*Касса 2 · [0-9]{2}:[0-9]{2}\\s*$'))
        expect(lock_line).to_be_visible()
        capture(page, 'lock-paid-1920.png')
        # After a restart, before the first PIN login, the lock screen still knows this desk
        # sells and its number (the hint of the last pos_sale answer).
        page.reload()
        expect(button(page, '1')).to_be_visible()
        paid_lock(page)
        for width, height in ((1920, 1080), (1366, 768)):
            page.set_viewport_size({'width': width, 'height': height})
            expect(lock_line).to_be_visible()
            on_screen(page, lock_line, f'lock {width}')
        capture(page, 'lock-paid-desk-1366.png')
        # The opening screen of the next shift (the shift manager signs in): «Касса 2 · ».
        for digit in '2468':
            button(page, digit).click()
        subtitle = page.locator('.shift-open-subtitle')
        expect(subtitle).to_contain_text('Тестовая точка · Касса 2 · ')
        expect(subtitle).to_contain_text(' · открывает Тестовый начальник (Начальник смены)')
        for width, height in ((1366, 768), (1920, 1080)):
            page.set_viewport_size({'width': width, 'height': height})
            on_screen(page, subtitle, f'opening {width}')
            capture(page, f'shift-open-desk-{width}.png')
        no_test_text(page, 'opening, desk 2')
        # The operator clears the number (desk --clear): no number again, exactly as before 028.
        urlopen(fixture['control'] + '/desk-null').read()
        page.reload()
        expect(subtitle).to_be_visible()
        expect(subtitle).not_to_contain_text('Касса')
        expect(subtitle).to_contain_text('Тестовая точка · ')
        assert page.evaluate(DESK_HINT) is None
        assert page.evaluate(HINT) == 'pos_sale'
        # A restart of the window (same desk, no session): the lock screen of a desk that sells,
        # without a number.
        page.close()
        page = context.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(url)
        expect(button(page, '1')).to_be_visible()
        paid_lock(page)
        expect(page.get_by_text(re.compile('^\\s*[0-9]{2}:[0-9]{2}\\s*$')).first).to_be_visible()
        expect(page.get_by_text(DESK_NUMBER)).to_have_count(0)
        assert not errors, errors
        assert not external, external
    except Exception:
        page.screenshot(path=str(output / 'sale-failure.png'))
        print('RENDER_ERRORS', errors)
        print(page.locator('body').inner_text()[-1800:])
        raise
    finally:
        browser.close()
