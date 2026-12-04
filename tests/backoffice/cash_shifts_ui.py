"""«Кассовые смены» of «Касса» (stage 4, owner 04.12.2026, as iiko «Активные смены») in Chromium.

See cash-shifts-browser.test.mjs: the built cabinet behind its operator proxy, the API stubbed by
the contract of docs/operations/backoffice-cash-shifts.md. The manager: the tab, one table per cash
desk with its totals, the side card «Смена №N» («Наличные в кассе», «Выручка», Kaspi terminal,
Webkassa, «Приём»), «Принять смену» with and without the required comment, «Только принятые», an
open shift, a shift accepted meanwhile in another window. The shift manager without the right. A
server without 095. The phone width. Screenshots at 1440x900 and 390x844, scale 1, Asia/Almaty.
Synthetic data only.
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
COMMENT_159 = 'Недостача 500 ₸: кассир дал сдачу больше, чек внесём завтра'
COMMENT_42 = 'Разница терминала: возврат прошёл на другой карте'


def control(action, **params):
    query = '&'.join(f'{k}={v}' for k, v in params.items())
    url = f"{config['control']}/{action}?{query}"
    urllib.request.urlopen(urllib.request.Request(url, method='POST'), timeout=10).read()


with sync_playwright() as pw:
    launch = {'args': ['--lang=ru-RU']}
    if config.get('chrome'):
        launch['executable_path'] = config['chrome']
    browser = pw.chromium.launch(**launch)
    errors = []

    def session(credential, width=1440, height=900):
        page = browser.new_page(viewport={'width': width, 'height': height}, device_scale_factor=1,
                                timezone_id='Asia/Almaty', locale='ru-RU')
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(config['url'] + '#pos')
        page.get_by_test_id('credential-file').set_input_files({
            'name': 'person.json', 'mimeType': 'application/json',
            'buffer': json.dumps(credential).encode()}, timeout=15000)
        expect(page.locator('.user')).to_be_visible()
        expect(page.get_by_test_id('pos-day')).to_be_visible(timeout=15000)
        page.get_by_test_id('pos-day-tab-cash-shifts').click()
        expect(page.get_by_test_id('pos-day-tab-cash-shifts')).to_have_attribute('aria-pressed', 'true')
        expect(page.get_by_test_id('cs-desk')).to_have_count(2, timeout=15000)
        return page

    def capture(page, name, full=False):
        page.evaluate("""async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));}""")
        page.screenshot(path=str(output / name), full_page=full)

    def staff_text(page, where='main'):
        text = page.locator(where).inner_text()
        assert not any(d in text for d in LONG_DASHES), 'long dashes in ' + where
        assert 'тест' not in text.lower(), 'the word «тест» on a staff screen: ' + where

    def desk(page, label):
        return page.get_by_test_id('cs-desk').filter(has=page.locator('h3', has_text=label))

    def row(page, label, number):
        return desk(page, label).locator('tr.cs-row').filter(
            has=page.get_by_role('button', name=f'Открыть смену №{number},'))

    def status(page, label, number):
        return row(page, label, number).locator('td').nth(7)

    def card(page):
        return page.get_by_test_id('cs-card')

    def close_card(page):
        card(page).get_by_test_id('cs-card-close').click()
        expect(card(page)).to_have_count(0)

    # ---- The tab, the desks, the totals ------------------------------------------------
    manager = session(config['manager'])
    expect(manager.get_by_test_id('cs-from')).to_have_value(config['from'])
    expect(manager.get_by_test_id('cs-to')).to_have_value(config['to'])
    expect(manager.get_by_test_id('cs-accepted-only')).not_to_be_checked()
    heads = desk(manager, 'Касса 3').locator('th').all_inner_texts()
    assert [h.strip().lower() for h in heads] == [
        'смена №', 'учётный день', 'время', 'наличные', 'карты', 'итого', 'кассир', 'статус'], heads
    expect(desk(manager, 'Касса 3').locator('tr.cs-row')).to_have_count(3)
    expect(desk(manager, 'Касса 4').locator('tr.cs-row')).to_have_count(3)
    numbers = desk(manager, 'Касса 3').get_by_test_id('cs-open').all_inner_texts()
    assert numbers == ['№160', '№159', '№158'], numbers
    expect(status(manager, 'Касса 3', 160)).to_have_text('Открыта')
    expect(status(manager, 'Касса 3', 159)).to_contain_text('Закрыта')
    expect(status(manager, 'Касса 3', 159)).to_contain_text('расхождение наличных -500 ₸')
    expect(status(manager, 'Касса 3', 158)).to_have_text('Закрыта')
    expect(status(manager, 'Касса 4', 41)).to_have_text('Принята')
    expect(row(manager, 'Касса 3', 158).locator('td').nth(2)).to_have_text('09:00 - 23:10')
    expect(row(manager, 'Касса 3', 160).locator('td').nth(2)).to_have_text('с 09:00')
    expect(row(manager, 'Касса 4', 41).locator('td').nth(6)).to_have_text(
        'Айгерим Синтетическая, закрыл Данияр Синтетический')
    expect(desk(manager, 'Касса 3').get_by_test_id('cs-desk-totals')).to_have_text(
        'Итого по кассе: наличные 668 760 ₸, карты 150 000 ₸, всего 818 760 ₸')
    expect(manager.get_by_test_id('cs-accept-unavailable')).to_have_count(0)
    staff_text(manager)
    capture(manager, 'cash-shifts-1440.png', True)

    # ---- №159: discrepancy and an unrecorded receipt, the comment is required ------------
    row(manager, 'Касса 3', 159).locator('td').nth(2).click()
    c = card(manager)
    expect(c).to_be_visible()
    expect(c.locator('h2')).to_have_text('Смена №159')
    cash = c.get_by_test_id('cs-card-cash')
    keys = cash.locator('tr').evaluate_all('n => n.map(x => x.dataset.key)')
    assert keys == ['opening', 'sales', 'refunds', 'in', 'out', 'expected', 'counted',
                    'discrepancy', 'closing'], keys
    labels = [t.strip() for t in cash.locator('th').all_inner_texts()]
    assert labels == ['Входящий остаток', 'Наличная выручка', 'Возвраты наличными', 'Всего внесено',
                      'Всего изъято', 'Ожидалось', 'Пересчитано', 'Расхождение',
                      'Остаток на конец дня'], labels
    expect(cash.locator('tr[data-key=discrepancy] td')).to_have_text('-500 ₸')
    expect(cash.locator('tr[data-key=closing] td')).to_have_text('224 270 ₸')
    expect(c.get_by_test_id('cs-card-revenue')).to_contain_text('Наличные')
    expect(c.get_by_test_id('cs-card-revenue')).to_contain_text('Kaspi терминал')
    expect(c.get_by_test_id('cs-card-revenue')).not_to_contain_text('Питание')
    expect(c.locator('h4', has_text='Без выручки')).to_be_visible()
    expect(c.get_by_test_id('cs-card-no-revenue')).to_contain_text('Питание сотрудников')
    expect(c.get_by_test_id('cs-card-terminal')).to_have_text('Сумма терминала совпала с итогом кассы.')
    expect(c.get_by_test_id('cs-card-fiscal')).to_contain_text('Не оформлено чеков Webkassa: 1.')
    hint = c.get_by_test_id('cs-comment-hint')
    expect(hint).to_contain_text('Комментарий обязателен: расхождение наличных -500 ₸, не оформлено чеков Webkassa: 1.')
    c.get_by_test_id('cs-accept').click()
    expect(c.get_by_test_id('cs-accept-error')).to_contain_text('Напишите комментарий')
    expect(c.get_by_test_id('cs-comment')).to_be_focused()
    staff_text(manager, '[data-testid="cs-card"]')
    capture(manager, 'cash-shifts-card-required-1440.png')
    c.get_by_test_id('cs-comment').fill(COMMENT_159)
    c.get_by_test_id('cs-accept').click()
    expect(c.get_by_test_id('cs-accept-done')).to_have_text('Смена №159 принята.')
    lines = c.get_by_test_id('cs-acceptance-lines')
    expect(lines).to_contain_text('Синтетический управляющий')
    expect(lines).to_contain_text(COMMENT_159)
    expect(c.locator('.panel-head .op-badge')).to_have_text('Принята')
    expect(c.get_by_test_id('cs-accept')).to_have_count(0)
    capture(manager, 'cash-shifts-card-accepted-1440.png')
    close_card(manager)
    expect(status(manager, 'Касса 3', 159)).to_contain_text('Принята')

    # ---- №158: by the keyboard, the final withdrawal, no comment needed -------------------
    opener = row(manager, 'Касса 3', 158).get_by_test_id('cs-open')
    opener.focus()
    manager.keyboard.press('Enter')
    c = card(manager)
    expect(c.locator('h2')).to_have_text('Смена №158')
    cash = c.get_by_test_id('cs-card-cash')
    expect(cash.locator('tr[data-key=final] th')).to_have_text('Итоговое изъятие')
    expect(cash.locator('tr[data-key=final] td')).to_have_text('-224 770 ₸')
    expect(cash.locator('tr[data-key=closing] td')).to_have_text('0 ₸')
    expect(c.get_by_test_id('cs-comment-hint')).to_contain_text('по желанию')
    c.get_by_test_id('cs-accept').click()
    expect(c.get_by_test_id('cs-accept-done')).to_have_text('Смена №158 принята.')
    expect(c.get_by_test_id('cs-acceptance-lines')).to_contain_text('без комментария')
    close_card(manager)

    # ---- «Только принятые» ---------------------------------------------------------------
    manager.get_by_test_id('cs-accepted-only').check()
    expect(desk(manager, 'Касса 3').locator('tr.cs-row')).to_have_count(2)
    expect(desk(manager, 'Касса 4').locator('tr.cs-row')).to_have_count(1)
    expect(desk(manager, 'Касса 4').get_by_test_id('cs-desk-totals')).to_have_text(
        'Итого по кассе: наличные 222 920 ₸, карты 50 000 ₸, всего 272 920 ₸')
    capture(manager, 'cash-shifts-accepted-only-1440.png', True)
    manager.get_by_test_id('cs-accepted-only').uncheck()
    expect(desk(manager, 'Касса 3').locator('tr.cs-row')).to_have_count(3)

    # ---- An open shift has nothing to accept ---------------------------------------------
    row(manager, 'Касса 3', 160).locator('td').nth(5).click()
    c = card(manager)
    expect(c.locator('h2')).to_have_text('Смена №160')
    expect(c.get_by_test_id('cs-card-acceptance')).to_contain_text('Смена ещё открыта')
    expect(c.get_by_test_id('cs-accept')).to_have_count(0)
    close_card(manager)

    # ---- №42 accepted meanwhile in another window: the refusal and the fresh state ----------
    row(manager, 'Касса 4', 42).locator('td').nth(1).click()
    c = card(manager)
    expect(c.get_by_test_id('cs-card-terminal')).to_have_text('Разница терминала с итогом кассы: -200 ₸.')
    expect(c.get_by_test_id('cs-comment-hint')).to_contain_text('разница Kaspi терминала -200 ₸')
    c.get_by_test_id('cs-comment').fill(COMMENT_42)
    control('accept', number=42)
    c.get_by_test_id('cs-accept').click()
    expect(c.get_by_test_id('cs-accept-error')).to_contain_text('Смену уже приняли или она ещё не закрыта')
    expect(c.get_by_test_id('cs-acceptance-lines')).to_contain_text('Другой управляющий')
    capture(manager, 'cash-shifts-card-conflict-1440.png')
    close_card(manager)
    expect(status(manager, 'Касса 4', 42)).to_contain_text('Принята')
    manager.close()

    # ---- The shift manager without the right -------------------------------------------------
    shift = session(config['shift'])
    row(shift, 'Касса 4', 43).locator('td').nth(1).click()
    c = card(shift)
    expect(c.get_by_test_id('cs-accept-rights')).to_contain_text('старший смены')
    expect(c.get_by_test_id('cs-accept')).to_have_count(0)
    expect(c.get_by_test_id('cs-comment')).to_have_count(0)
    staff_text(shift, '[data-testid="cs-card"]')
    shift.close()

    # ---- A server without 095: a quiet note instead of the button --------------------------
    control('available', value='false')
    manager = session(config['manager'])
    expect(manager.get_by_test_id('cs-accept-unavailable')).to_contain_text('приём смен ещё не включён на сервере')
    row(manager, 'Касса 4', 43).locator('td').nth(1).click()
    c = card(manager)
    expect(c.get_by_test_id('cs-card-accept-unavailable')).to_be_visible()
    expect(c.get_by_test_id('cs-accept')).to_have_count(0)
    capture(manager, 'cash-shifts-no-095-1440.png')
    manager.close()
    control('available', value='true')

    # ---- The phone -----------------------------------------------------------------------
    phone = session(config['manager'], 390, 844)
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'«Кассовые смены» scroll the page sideways on a phone: {width}'
    wrap = desk(phone, 'Касса 3').get_by_test_id('cs-desk-table')
    inner = wrap.evaluate('w => [w.scrollWidth, w.clientWidth]')
    assert inner[0] > inner[1], f'the desk table must scroll inside its box: {inner}'
    box = wrap.bounding_box()
    assert box['x'] >= 15 and box['x'] + box['width'] <= 375 + 1, f'16 px gutter: {box}'
    capture(phone, 'cash-shifts-390.png', True)
    row(phone, 'Касса 3', 159).get_by_test_id('cs-open').click()
    c = card(phone)
    expect(c.locator('h2')).to_have_text('Смена №159')
    box = c.bounding_box()
    assert box['width'] <= 390, f'the card is wider than the phone: {box}'
    # The card never scrolls sideways; only its method tables scroll inside their own box.
    wide = c.evaluate('''d => [d.scrollWidth, d.clientWidth, [...d.querySelectorAll('*')]
        .filter(n => n.scrollWidth > n.clientWidth + 1 && n.clientWidth > 0
                     && !n.closest('.cs-table-wrap'))
        .map(n => n.tagName + '.' + n.className).slice(0, 6)]''')
    assert wide[0] <= wide[1], f'the card scrolls sideways: {wide}'
    width = phone.evaluate('document.documentElement.scrollWidth')
    assert width <= 390, f'the card scrolls the page sideways on a phone: {width}'
    capture(phone, 'cash-shifts-card-390.png')
    close_card(phone)
    phone.close()
    browser.close()
    assert not errors, errors
print('cash shifts ui: ok')
