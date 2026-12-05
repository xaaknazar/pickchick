"""«Явки с кассы» (edge 036) at the cash desk: the personal shift, not the cash shift."""
import json
import re
import sys
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from touch_layout import audit_touch_layout

fixture = json.loads(Path(sys.argv[1]).read_text())
url = fixture['url']
output = Path(fixture['output'])
MANAGER, CASHIER = fixture['manager'], fixture['cashier']
TIME = re.compile('[0-9]{2}:[0-9]{2}')


def pin(page, digits):
    for digit in digits:
        page.get_by_role('button', name=digit, exact=True).click()


def toast(page, pattern):
    # The toast also holds its hidden undo control, so its visible text is matched.
    expect(page.locator('.pos-toast')).to_contain_text(re.compile(pattern.strip('^$')))


def clean(locator, where):
    """Russian only: no test wording and no long dashes on the cashier's screen."""
    text = locator.inner_text()
    assert 'тест' not in text.lower(), (where, text)
    assert '—' not in text and '–' not in text, (where, text)


with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1920, 'height': 1080}, reduced_motion='reduce', has_touch=True)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    dialog = page.get_by_role('dialog', name='Личная смена')
    try:
        page.goto(url)
        # 1. No cash shift yet: the cashier only marks attendance, and the desk locks again.
        pin(page, '1357')
        expect(dialog.get_by_text('Начать личную смену?', exact=True)).to_be_visible()
        expect(dialog.locator('.personal-sub')).to_have_text(CASHIER + ' · отметка прихода в табель, без кассовой смены')
        clean(dialog, 'alone offer')
        audit_touch_layout(page, output, 'personal-alone', '.personal-modal')
        page.screenshot(path=str(output / 'personal-alone-1920.png'))
        dialog.get_by_role('button', name='Начать смену', exact=True).click()
        toast(page, '^Смена начата в [0-9]{2}:[0-9]{2}$')
        expect(dialog).to_have_count(0)
        expect(page.locator('.pin-key').first).to_be_visible()
        # Signed in again without a cash shift: the open personal shift may be ended; «Назад» locks.
        pin(page, '1357')
        expect(dialog.get_by_text('Закончить личную смену?', exact=True)).to_be_visible()
        expect(dialog.locator('.personal-sub')).to_have_text(re.compile('^\\s*' + CASHIER + ' · смена открыта в [0-9]{2}:[0-9]{2}\\s*$'))
        dialog.get_by_role('button', name='Назад', exact=True).click()
        expect(dialog).to_have_count(0)
        expect(page.locator('.pin-key').first).to_be_visible()

        # 2. The shift manager: «Начать смену» with one tap, then the cash shift as before.
        pin(page, '2468')
        expect(dialog.get_by_text('Начать личную смену?', exact=True)).to_be_visible()
        expect(dialog.locator('.personal-sub')).to_have_text(MANAGER + ' · отметка прихода в табель')
        expect(dialog.get_by_role('button', name='Позже', exact=True)).to_be_visible()
        clean(dialog, 'offer')
        dialog.get_by_role('button', name='Начать смену', exact=True).click()
        toast(page, '^Смена начата в [0-9]{2}:[0-9]{2}$')
        expect(page.locator('.shift-open-card')).to_be_visible()
        page.get_by_role('button', name='Открыть смену', exact=True).click()
        expect(page.get_by_role('button', name='СМЕНА', exact=True)).to_be_visible()

        # 3. The shift tab: the personal shift with its time; «Открытые смены» of the branch.
        page.get_by_role('button', name='СМЕНА', exact=True).click()
        expect(page.locator('.personal-line')).to_have_text(re.compile('^\\s*Начальник смены · личная смена с [0-9]{2}:[0-9]{2}\\s*$'))
        expect(page.locator('.personal-btn')).to_contain_text('Закончить смену')
        expect(page.locator('.personal-btn')).to_contain_text(re.compile('открыта в [0-9]{2}:[0-9]{2}'))
        page.get_by_role('button', name='Открытые смены', exact=True).click()
        listing = page.get_by_role('dialog', name='Открытые смены')
        rows = listing.locator('.personal-row')
        expect(rows).to_have_count(2)
        expect(rows.filter(has_text=CASHIER)).to_contain_text(re.compile('Кассир · с [0-9]{2}:[0-9]{2}'))
        expect(rows.filter(has_text=MANAGER)).to_contain_text(re.compile('Начальник смены · с [0-9]{2}:[0-9]{2}'))
        clean(listing, 'open shifts')
        audit_touch_layout(page, output, 'personal-list', '.personal-list')
        page.screenshot(path=str(output / 'personal-list-1920.png'))
        rows.filter(has_text=CASHIER).get_by_role('button', name='Закрыть', exact=True).click()
        toast(page, '^Смена закрыта: ' + CASHIER + '$')
        expect(rows).to_have_count(1)
        expect(rows.first).to_contain_text(MANAGER)
        listing.get_by_role('button', name='Закрыть список', exact=True).click()
        expect(listing).to_have_count(0)

        # 4. «Закончить смену» asks once more, then the line says it is not started.
        page.locator('.personal-btn').click()
        expect(dialog.get_by_text('Закончить личную смену?', exact=True)).to_be_visible()
        clean(dialog, 'end')
        audit_touch_layout(page, output, 'personal-end', '.personal-modal')
        dialog.get_by_role('button', name='Закончить смену', exact=True).click()
        toast(page, '^Смена закончена в [0-9]{2}:[0-9]{2}$')
        expect(dialog).to_have_count(0)
        expect(page.locator('.personal-line')).to_have_text('Начальник смены · личная смена не начата')
        expect(page.locator('.personal-btn')).to_contain_text('Начать смену')
        # The cash shift is still open: selling never needs a personal shift.
        expect(page.get_by_role('button', name='Закрыть смену', exact=True)).to_be_visible()

        # 5. The cashier signs in on the open cash shift: offered again, «Позже» keeps selling.
        page.get_by_role('button', name='Блокировать', exact=True).click()
        pin(page, '1357')
        expect(dialog.get_by_text('Начать личную смену?', exact=True)).to_be_visible()
        dialog.get_by_role('button', name='Позже', exact=True).click()
        expect(dialog).to_have_count(0)
        expect(page.get_by_role('button', name='СМЕНА', exact=True)).to_be_visible()
        page.get_by_role('button', name='СМЕНА', exact=True).click()
        expect(page.locator('.personal-line')).to_have_text('Кассир · личная смена не начата')
        # A cashier has no «Открытые смены».
        expect(page.get_by_role('button', name='Открытые смены', exact=True)).to_have_count(0)
        assert errors == [], errors
    except Exception:
        page.screenshot(path=str(output / 'personal-failure.png'))
        print('RENDER_ERRORS', errors)
        print(page.locator('body').inner_text()[-1500:])
        raise
    context.close()
    browser.close()
print('POS personal shift: alone without a cash shift, offer after PIN, open shifts list, close other, end own; 16 workstation viewports passed.')
