"""«Персонал», срез 3 in «Смены» (workforce-pay-browser.test.mjs): synthetic data only."""
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect


def clean(locator):
    for text in locator.all_inner_texts():
        assert "—" not in text and "–" not in text, text
        assert "тест" not in text.lower(), text


with sync_playwright() as p:
    chrome = os.environ.get("BACKOFFICE_CHROME")
    browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
    page = browser.new_page(viewport={"width": 1440, "height": 1000}, locale="ru-RU", accept_downloads=True)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(sys.argv[1])
    expect(page.get_by_role("heading", name="Смены и команда")).to_be_visible()

    # «Сотрудники»: the pay scheme of a position, where the hourly rates are.
    page.get_by_role("button", name="Сотрудники", exact=True).click()
    schemes = page.get_by_test_id("wf-schemes")
    expect(schemes.get_by_role("heading", name="Оплата по должностям")).to_be_visible()
    expect(schemes).to_contain_text("Схемы оплаты не заданы")
    page.get_by_role("button", name="Добавить схему оплаты", exact=True).click()
    editor = page.locator(".wf-editor")
    expect(editor.get_by_role("heading", name="Схема оплаты должности")).to_be_visible()
    editor.get_by_label("Должность", exact=True).select_option("fryer")
    editor.get_by_label("Тип оплаты", exact=True).select_option("shift")
    editor.get_by_label("Питание персонала", exact=True).select_option("over_limit")
    editor.get_by_label("За смену, ₸", exact=True).fill("8000")
    editor.get_by_label("Лимит питания за смену, ₸", exact=True).fill("1000")
    editor.get_by_label("Действует с", exact=True).fill("2026-11-01")
    editor.get_by_label("Причина добавления или изменения").fill("Оплата жарщика за смену")
    page.get_by_role("button", name="Сохранить", exact=True).click()
    expect(page.get_by_role("status")).to_have_text("Сохранено на сервере. История изменений обновлена.")
    row = schemes.get_by_role("row").filter(has_text="fryer")
    expect(row).to_contain_text("За смену 8 000,00 ₸")
    expect(row).to_contain_text("Удерживать сверх 1 000,00 ₸ за смену")
    expect(row).to_contain_text("01.11.2026")
    clean(schemes)
    page.screenshot(path=".local/workforce-pay-ui/schemes-1440.png", full_page=True)

    # «Начисления»: the statement, staff meals, payments.
    page.get_by_role("button", name="Начисления", exact=True).click()
    statement = page.get_by_test_id("wf-statement")
    expect(statement.get_by_role("heading", name="Расчётная ведомость")).to_be_visible()
    expect(page.get_by_test_id("wf-statement-review")).to_have_text("до проверки бухгалтером")
    erlan = statement.get_by_role("row").filter(has_text="Синтетический Ерлан")
    # One shift of 8 000; meals over the limit of the worked day: 1 200 - 1 000.
    expect(erlan).to_contain_text("8 000,00 ₸")
    expect(erlan).to_contain_text("питание 200,00 ₸")
    expect(erlan).to_contain_text("7 800,00 ₸")
    for header in ["Начислено", "Удержано", "Выплачено", "К выплате"]:
        expect(statement.get_by_role("columnheader", name=header, exact=True)).to_be_visible()

    meals = page.get_by_test_id("wf-meals")
    expect(meals.get_by_role("heading", name="Питание персонала")).to_be_visible()
    expect(
        meals.get_by_role("row").filter(
            has=page.get_by_role("cell", name="Синтетический Ерлан", exact=True)
        )
    ).to_contain_text("Совпало с ФИО карточки")
    guest = meals.get_by_role("row").filter(has_text="Гость Синтетический")
    expect(guest).to_contain_text("Сотрудник не найден")
    expect(page.get_by_test_id("wf-meals-unresolved")).to_have_text(
        "Не сопоставлено: 1. Выберите сотрудника или «Не удерживать»."
    )
    page.get_by_label("Сотрудник для «Гость Синтетический»").select_option("skip")
    expect(page.get_by_test_id("wf-meals-unresolved")).to_have_count(0)
    expect(meals.get_by_role("row").filter(has_text="Гость Синтетический")).to_contain_text(
        "Не удерживать"
    )
    clean(meals)

    payments = page.get_by_test_id("wf-payments")
    expect(payments).to_contain_text("Выплат за месяц нет.")
    payments.get_by_role("button", name="Добавить выплату", exact=True).click()
    editor = page.locator(".wf-editor")
    expect(editor.get_by_role("heading", name="Выплата", exact=True)).to_be_visible()
    editor.get_by_label("Дата выплаты", exact=True).fill("2026-11-15")
    editor.get_by_label("Сумма, ₸", exact=True).fill("10000")
    editor.get_by_label("Примечание", exact=True).fill("Аванс наличными")
    editor.get_by_label("Причина добавления или изменения").fill("Выдан аванс")
    page.get_by_role("button", name="Сохранить", exact=True).click()
    payments = page.get_by_test_id("wf-payments")
    paid = payments.get_by_role("row").filter(has_text="Аванс наличными")
    expect(paid).to_contain_text("10 000,00 ₸")
    expect(paid).to_contain_text("Действует")
    erlan = page.get_by_test_id("wf-statement").get_by_role("row").filter(has_text="Синтетический Ерлан")
    expect(erlan).to_contain_text("-2 200,00 ₸")
    expect(erlan.locator(".wf-overpaid").first).to_be_visible()
    expect(erlan).to_contain_text("переплата")
    page.screenshot(path=".local/workforce-pay-ui/pay-1440.png", full_page=True)

    with page.expect_download() as download:
        page.get_by_role("button", name="Скачать расчётную ведомость CSV", exact=True).click()
    text = Path(download.value.path()).read_text(encoding="utf-8-sig")
    assert "до проверки бухгалтером" in text, text
    assert "Синтетический Ерлан" in text, text

    paid.get_by_role("button", name="Аннулировать", exact=True).click()
    expect(page.get_by_role("heading", name="Аннулировать выплату?")).to_be_visible()
    page.get_by_label("Причина аннулирования").fill("Ошибочная выплата")
    page.get_by_role("button", name="Аннулировать выплату", exact=True).click()
    payments = page.get_by_test_id("wf-payments")
    expect(payments.get_by_role("row").filter(has_text="Аванс наличными")).to_contain_text(
        "Аннулирована: Ошибочная выплата"
    )
    expect(
        page.get_by_test_id("wf-statement").get_by_role("row").filter(has_text="Синтетический Ерлан")
    ).to_contain_text("7 800,00 ₸")
    clean(page.locator(".workforce"))

    page.set_viewport_size({"width": 393, "height": 900})
    page.screenshot(path=".local/workforce-pay-ui/pay-393.png", full_page=True)
    wide = page.evaluate(
        """() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right))"""
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), ("Pay tab overflows on mobile", wide)
    assert errors == [], errors
    browser.close()
print("workforce pay ui ok")
