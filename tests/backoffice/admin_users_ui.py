"""«Администрирование» (admin-users-browser.test.mjs): synthetic data only."""
import os
import re
import sys
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1]
SHOTS = ".local/admin-users-ui"
PASSWORD = "Синтетическая фраза для входа 2026"


def clean(locator):
    for text in locator.all_inner_texts():
        assert "—" not in text and "–" not in text, text
        assert "тест" not in text.lower(), text


def fits(page, what):
    wide = page.evaluate(
        """() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right))"""
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (what, wide)


def send(dialog, test_id, reason):
    dialog.get_by_test_id(f"{test_id}-reason").fill(reason)
    dialog.get_by_test_id(f"{test_id}-submit").click()


def user_row(page, text):
    return page.get_by_test_id("au-users").get_by_role("row").filter(has_text=text)


with sync_playwright() as p:
    chrome = os.environ.get("BACKOFFICE_CHROME")
    browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
    page = browser.new_page(viewport={"width": 1280, "height": 900}, locale="ru-RU")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE + "/")

    # «Пользователи»: the owner, without «Отключить» on the own row.
    me = user_row(page, "Синтетический владелец")
    expect(me).to_contain_text("это вы")
    expect(me).to_contain_text("Владелец")
    expect(me.get_by_role("button", name="Отключить")).to_have_count(0)

    # Invite: the reason is asked, the link is shown once.
    page.get_by_test_id("au-invite").click()
    d = page.get_by_test_id("au-invite-dialog")
    d.get_by_test_id("au-invite-name").fill("Синтетический повар")
    d.get_by_test_id("au-invite-username").fill("Synth.Cook")
    d.get_by_test_id("au-invite-role").select_option(label="Старший смены")
    d.get_by_test_id("au-invite-dialog-submit").click()
    expect(d.locator(".op-form-error")).to_contain_text("Укажите причину")
    clean(d)
    page.screenshot(path=f"{SHOTS}/invite-1280.png")
    send(d, "au-invite-dialog", "Новый повар на точке")
    secret = page.get_by_test_id("au-secret")
    expect(secret).to_be_visible()
    link = secret.get_by_test_id("au-link").input_value()
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+/backoffice/#invite=[a-f0-9]{64}", link), link
    token = link.split("#invite=")[1]
    expect(secret).to_contain_text("показывается один раз")
    clean(secret)
    secret.get_by_test_id("au-secret-done").click()
    expect(page.get_by_test_id("au-secret")).to_have_count(0)
    cook = user_row(page, "synth.cook")
    expect(cook).to_contain_text("Приглашён")
    expect(cook).to_contain_text("Старший смены")

    # The same login again: the precise reason in words.
    page.get_by_test_id("au-invite").click()
    d = page.get_by_test_id("au-invite-dialog")
    d.get_by_test_id("au-invite-name").fill("Другой повар")
    d.get_by_test_id("au-invite-username").fill("synth.cook")
    send(d, "au-invite-dialog", "Повтор логина")
    expect(d.locator(".op-form-error")).to_have_text("Этот логин уже занят. Придумайте другой.")
    d.get_by_test_id("au-invite-dialog-cancel").click()

    # «Роли»: a ready role is read only; an own role from the rights of the owner.
    page.get_by_test_id("au-tab-roles").click()
    roles = page.get_by_test_id("au-roles")
    for name in ["Владелец", "Управляющий", "Старший смены", "Бухгалтер", "Аналитик"]:
        expect(roles).to_contain_text(name)
    roles.get_by_test_id("au-edit-owner").click()
    view = page.get_by_test_id("au-role-view")
    expect(view.get_by_test_id("au-right-admin.users")).to_be_checked()
    expect(view.get_by_test_id("au-right-admin.users")).to_be_disabled()
    view.get_by_test_id("au-role-view-close").click()
    page.get_by_test_id("au-new-role").click()
    ed = page.get_by_test_id("au-role-editor")
    ed.get_by_test_id("au-role-name").fill("Кассир плюс")
    ed.get_by_test_id("au-role-base").select_option("analyst")
    expect(ed.get_by_test_id("au-right-reports.read")).to_be_checked()
    expect(ed.get_by_test_id("au-right-reports.read")).to_be_disabled()
    expect(ed.get_by_test_id("au-right-admin.users")).to_be_disabled()
    expect(ed.get_by_test_id("au-right-admin.users")).not_to_be_checked()
    # Only the rights of the features that are on: the journal is on here, the discounts are off.
    expect(ed.get_by_test_id("au-right-audit.read")).to_have_count(1)
    expect(ed.get_by_test_id("au-right-discounts.write")).to_have_count(0)
    expect(ed).to_contain_text("Права выключенных функций здесь не показаны")
    ed.get_by_test_id("au-right-stops.write").check()
    clean(ed)
    page.screenshot(path=f"{SHOTS}/role-editor-1280.png")
    send(ed, "au-role-editor", "Кассиру нужны стопы")
    own = page.get_by_test_id("au-roles").get_by_role("row").filter(has_text="Кассир плюс")
    expect(own).to_contain_text("своя")
    journal = page.get_by_test_id("au-journal")
    expect(journal).to_contain_text("Роль сохранена")
    expect(journal).to_contain_text("Приглашение")
    expect(journal).to_contain_text("Кассиру нужны стопы")
    page.screenshot(path=f"{SHOTS}/roles-1280.png", full_page=True)

    # The own role on the point.
    page.get_by_test_id("au-tab-users").click()
    user_row(page, "synth.cook").get_by_role("button", name="Роль", exact=True).click()
    rd = page.get_by_test_id("au-role-dialog")
    expect(rd).to_contain_text("Сейчас: Старший смены.")
    rd.get_by_test_id("au-role-select").select_option(label="Кассир плюс")
    send(rd, "au-role-dialog", "Перевод на кассу")
    expect(user_row(page, "synth.cook")).to_contain_text("Кассир плюс")
    clean(page.get_by_test_id("admin-users"))
    page.screenshot(path=f"{SHOTS}/users-1280.png", full_page=True)

    # The person opens the link on a phone and sets the password.
    phone = browser.new_page(viewport={"width": 390, "height": 844}, locale="ru-RU")
    phone.on("pageerror", lambda e: errors.append(str(e)))
    phone.goto(f"{BASE}/invite#invite={token}")
    expect(phone.get_by_test_id("invite-who")).to_contain_text("synth.cook")
    assert "#invite" not in phone.url, phone.url
    phone.get_by_test_id("invite-password").fill("короткий пароль")
    phone.get_by_test_id("invite-repeat").fill("короткий пароль")
    phone.get_by_test_id("invite-submit").click()
    expect(phone.get_by_test_id("invite-error")).to_have_text("Пароль должен быть не короче 16 знаков.")
    phone.get_by_test_id("invite-password").fill(PASSWORD)
    phone.get_by_test_id("invite-repeat").fill(PASSWORD + "!")
    phone.get_by_test_id("invite-submit").click()
    expect(phone.get_by_test_id("invite-error")).to_have_text("Пароли не совпадают.")
    clean(phone.get_by_test_id("invite-page"))
    fits(phone, "Invite page overflows at 390")
    phone.screenshot(path=f"{SHOTS}/invite-page-390.png", full_page=True)
    phone.get_by_test_id("invite-repeat").fill(PASSWORD)
    phone.get_by_test_id("invite-submit").click()
    expect(phone.get_by_test_id("signed-in")).to_be_visible()
    # The link works once (a new document, not a jump to the anchor).
    phone.goto("about:blank")
    phone.goto(f"{BASE}/invite#invite={token}")
    expect(phone.get_by_test_id("invite-problem")).to_contain_text("Ссылка недействительна")
    clean(phone.locator("main"))
    phone.close()

    # Disable, enable, a new link instead of the password.
    page.get_by_test_id("au-refresh").click()
    expect(user_row(page, "synth.cook")).to_contain_text("Работает")
    user_row(page, "synth.cook").get_by_role("button", name="Отключить", exact=True).click()
    dd = page.get_by_test_id("au-disable-dialog")
    expect(dd).to_contain_text("выйдет на всех устройствах")
    send(dd, "au-disable-dialog", "Ушёл в отпуск")
    expect(user_row(page, "synth.cook")).to_contain_text("Отключён")
    user_row(page, "synth.cook").get_by_role("button", name="Включить", exact=True).click()
    send(page.get_by_test_id("au-enable-dialog"), "au-enable-dialog", "Вернулся из отпуска")
    expect(user_row(page, "synth.cook")).to_contain_text("Работает")
    user_row(page, "synth.cook").get_by_role("button", name="Сбросить пароль", exact=True).click()
    send(page.get_by_test_id("au-reset_password-dialog"), "au-reset_password-dialog", "Забыл пароль")
    again = page.get_by_test_id("au-secret").get_by_test_id("au-link").input_value()
    assert again != link and "#invite=" in again, again
    page.get_by_test_id("au-secret-done").click()
    expect(user_row(page, "synth.cook")).to_contain_text("Приглашён")

    # The phone width: the tables become cards, nothing wider than the screen.
    page.set_viewport_size({"width": 390, "height": 844})
    fits(page, "Users overflow at 390")
    page.screenshot(path=f"{SHOTS}/users-390.png", full_page=True)
    page.get_by_test_id("au-tab-roles").click()
    expect(page.get_by_test_id("au-journal")).to_contain_text("Сброс пароля")
    fits(page, "Roles overflow at 390")
    page.screenshot(path=f"{SHOTS}/roles-390.png", full_page=True)
    page.get_by_test_id("au-new-role").click()
    fits(page, "Role editor overflows at 390")
    page.screenshot(path=f"{SHOTS}/role-editor-390.png", full_page=True)
    page.get_by_test_id("au-role-editor-cancel").click()
    clean(page.get_by_test_id("admin-users"))
    assert errors == [], errors
    browser.close()
print("admin users ui ok")
