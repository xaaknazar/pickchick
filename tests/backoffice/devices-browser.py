"""Offline synthetic stories: layout, roles, pairing inputs, and safe password reset form."""
import json
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

origin = sys.argv[1]
output = Path(sys.argv[2])
output.mkdir(parents=True, exist_ok=True)
errors = []
results = []
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.on("pageerror", lambda e: errors.append(str(e)))
    for story, heading in [
        ("backoffice-devices--manager", "Устройства точки"),
        ("backoffice-devices--analyst", "Устройства точки"),
        ("backoffice-devices--one-time-code", "Устройства точки"),
        ("backoffice-devices--kiosk-pairing", "Устройства точки"),
        ("backoffice-devices--desk-code", "Устройства точки"),
        ("backoffice-devices--point-code", "Устройства точки"),
        ("backoffice-devices--point-server", "Устройства точки"),
        ("kitchen-terminalpairing--kitchen", "Подключение кухни"),
        ("kitchen-terminalpairing--assembly", "Подключение сборки"),
        ("kitchen-terminalpairing--display", "Подключение табло"),
        ("kitchen-displayaccess--empty", "Табло выдачи"),
        ("kitchen-displayaccess--offline", "Табло выдачи"),
    ]:
        for width in [1440, 768, 393]:
            page.set_viewport_size({"width": width, "height": 900})
            page.goto(origin + "/iframe.html?id=" + story + "&viewMode=story")
            expect(page.get_by_role("heading", name=heading, exact=True)).to_be_visible()
            page.wait_for_function("[...document.querySelectorAll('link[data-operation-story]')].every(e=>e.sheet!==null)")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (story, width)
            if "devices--" in story:
                assert page.locator(".device-table-wrap").evaluate("e=>e.scrollWidth<=e.clientWidth+1"), (story,width,"internal overflow")
            if "kiosk-pairing" in story:
                expect(page.get_by_role("heading", name="Данные для iPad", exact=True)).to_be_visible()
                expect(page.get_by_text("abcd2345efgh6789", exact=True)).to_be_visible()
                expect(page.get_by_text("Ждём ввода на iPad", exact=True)).to_be_visible()
                assert page.get_by_role("button", name="Подключить киоск", exact=True).count() == 1
                page.screenshot(path=str(output / (story + "-" + str(width) + ".png")), full_page=True)
            if "desk-code" in story:
                expect(page.get_by_role("heading", name="Код для новой кассы", exact=True)).to_be_visible()
                # «Код из 4 цифр» (owner 03.12.2026): the digits large, the long code folded below.
                expect(page.locator("[data-testid=device-short-code]")).to_have_text("4827")
                expect(page.get_by_text("Длинный код, если касса не принимает 4 цифры", exact=True)).to_be_visible()
                expect(page.get_by_text("Касса сама найдёт сервер точки.", exact=False).first).to_be_visible()
                desk = page.get_by_role("row").filter(has=page.get_by_text("Касса 1", exact=True))
                expect(desk.get_by_text("Подключена", exact=True)).to_be_visible()
                assert desk.get_by_role("button", name="Отключить", exact=True).count() == 1
                assert page.get_by_role("button", name="Добавить кассу", exact=True).count() == 1
                page.screenshot(path=str(output / (story + "-" + str(width) + ".png")), full_page=True)
            if "point-code" in story:
                expect(page.get_by_role("heading", name="Код для основной кассы", exact=True)).to_be_visible()
                expect(page.get_by_text("4827", exact=True)).to_be_visible()
                expect(page.get_by_text("станет её сервером", exact=False).first).to_be_visible()
                assert page.get_by_role("button", name="Установить основную кассу", exact=True).count() == 1
                assert page.get_by_role("button", name="Добавить кассу", exact=True).count() == 1
                page.screenshot(path=str(output / (story + "-" + str(width) + ".png")), full_page=True)
                if width == 1440:
                    page.get_by_role("button", name="Установить основную кассу", exact=True).click()
                    dialog = page.get_by_role("dialog")
                    expect(dialog.get_by_text("Для второй и следующих касс нажмите «Добавить кассу».", exact=False)).to_be_visible()
                    page.screenshot(path=str(output / "point-install-dialog.png"))
                    dialog.get_by_role("button", name="Отмена", exact=True).click()
            if "point-server" in story and width in (1440, 393):
                # «Заменить сервер точки» (owner 03.12.2026): the server first, then the code.
                page.get_by_role("button", name="Установить основную кассу", exact=True).click()
                dialog = page.get_by_role("dialog")
                expect(dialog.get_by_role("heading", name="Сервер точки сейчас", exact=True)).to_be_visible()
                expect(dialog.get_by_text("PICKCHICK-01", exact=True)).to_be_visible()
                assert dialog.get_by_role("button", name="Получить код", exact=True).count() == 0
                dialog.get_by_role("button", name="Заменить сервер", exact=True).click()
                confirm = page.get_by_role("dialog")
                expect(confirm.get_by_role("heading", name="Заменить сервер точки", exact=True)).to_be_visible()
                expect(confirm.get_by_text("Включить его обратно нельзя.", exact=False)).to_be_visible()
                expect(confirm.get_by_text("«Добавить кассу» и «Подключить экран»", exact=False)).to_be_visible()
                confirm.get_by_role("button", name="Заменить сервер", exact=True).click()
                expect(confirm.get_by_text("Введите точное название сервера и причину.", exact=True)).to_be_visible()
                page.screenshot(path=str(output / ("point-server-replace-" + str(width) + ".png")))
                confirm.get_by_role("button", name="Отмена", exact=True).click()
            if "analyst" in story:
                assert page.get_by_role("button", name="Установить основную кассу", exact=True).count() == 0
                assert page.get_by_role("button", name="Подключить киоск", exact=True).count() == 0
                assert page.get_by_role("button", name="Восстановить пароль кухни", exact=True).count() == 0
                assert page.get_by_role("button", name="Подключить экран", exact=True).count() == 0
                assert page.get_by_role("button", name="Добавить кассу", exact=True).count() == 0
            if "devices--manager" in story:
                edge = page.get_by_role("row").filter(has=page.get_by_text("Касса Abay Plaza", exact=True))
                assert edge.get_by_role("button", name="Отключить", exact=True).count() == 0
            if len(sys.argv)>3 and width==768:
                page.add_script_tag(path=sys.argv[3])
                violations=page.evaluate("async()=> (await axe.run(document.querySelector('#app'),{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}})).violations.map(v=>({id:v.id,impact:v.impact,nodes:v.nodes.map(n=>n.target)}))")
                assert not violations,(story,violations)
            if "devices--manager" in story or ("devices--one-time-code" in story and width==393):
                page.screenshot(path=str(output / (story + "-" + str(width) + ".png")), full_page=True)
            results.append({"story": story, "width": width, "overflow": False})
    page.set_viewport_size({"width": 768, "height": 900})
    page.goto(origin + "/iframe.html?id=kitchen-passwordreset--form&viewMode=story")
    page.get_by_role("button", name="Показать восстановление пароля").click()
    expect(page.get_by_role("dialog")).to_be_visible()
    page.get_by_label("Код восстановления").fill("abcd-" * 7 + "abcd")
    page.get_by_label("Новый пароль", exact=True).fill("Synthetic-private-password")
    page.get_by_label("Повторите пароль").fill("Different-private-password")
    page.get_by_role("button", name="Сохранить пароль").click()
    expect(page.get_by_role("alert")).to_have_text("Пароли не совпадают.")
    page.get_by_label("Повторите пароль").fill("Synthetic-private-password")
    page.get_by_role("button", name="Сохранить пароль").click()
    expect(page.get_by_role("alert")).to_contain_text("Код не принят")
    assert page.get_by_label("Новый пароль", exact=True).input_value() == ""
    assert page.get_by_label("Код восстановления").input_value() == ""
    assert page.evaluate("JSON.stringify({...localStorage,...sessionStorage})") == "{}"
    page.screenshot(path=str(output / "password-reset.png"), full_page=True)
    assert not errors, errors
    browser.close()
(output / "verification.json").write_text(json.dumps({"stories": results, "passwordForm": "passed", "errors": errors}, indent=2))
print(json.dumps({"storyChecks": len(results), "passwordForm": "passed", "errors": len(errors)}))
