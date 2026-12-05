"""«Настройки точки» (branch-settings-browser.test.mjs): synthetic data only."""
import os
import sys
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1]
BIN = sys.argv[2]
SHOTS = ".local/branch-settings-ui"


def clean(locator):
    for text in locator.all_inner_texts():
        assert "—" not in text and "–" not in text, text
        assert "тест" not in text.lower(), text


def fits(page, what):
    wide = page.evaluate(
        """() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right))"""
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (what, wide)


with sync_playwright() as p:
    chrome = os.environ.get("BACKOFFICE_CHROME")
    browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
    context = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ru-RU")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE + "/")
    t = page.get_by_test_id

    # Only the settings tab: «Пользователи» are off for this page.
    expect(t("au-tab-settings")).to_have_attribute("aria-pressed", "true")
    expect(t("au-tab-users")).to_have_count(0)
    expect(t("bs-bin")).to_have_text(BIN)
    expect(t("bs-branch")).to_contain_text("SYNC")
    expect(t("bs-history")).to_contain_text("Изменений пока не было.")
    expect(t("bs-delivery")).to_have_text("Тексты чека не заданы: касса печатает свои строки.")
    # Nothing changed yet: nothing to save. The built-in lines of the receipt.
    expect(t("bs-save")).to_be_disabled()
    expect(t("bs-preview-lead")).to_have_count(0)
    expect(t("bs-preview")).to_contain_text("Спасибо, что выбрали PickChick!")
    clean(page.locator("main"))
    fits(page, "1280 first")

    # Problems in words, before the server is asked.
    t("bs-address-kk").fill("Алматы қ., Абай даңғылы, 1")
    expect(t("bs-save")).to_be_enabled()
    t("bs-save").click()
    expect(t("bs-problem")).to_have_text("Укажите адрес на обоих языках или оставьте оба поля пустыми.")
    t("bs-address-ru").fill("г. Алматы, проспект Абая, 1")
    t("bs-phone").fill("8 (700) 000-00-00")
    t("bs-close-4").fill("02:00")
    t("bs-closed-6").check()
    expect(t("bs-open-6")).to_be_disabled()
    t("bs-start").select_option(label="04:00")
    t("bs-thanks-kk").fill("Рахмет, тағы келіңіз!")
    t("bs-thanks-ru").fill("Спасибо, приходите ещё!")
    t("bs-footer-kk").fill("а\nб\nв")
    # The preview follows the typing: Kazakh first and larger.
    expect(t("bs-preview-lead").first).to_have_text("Рахмет, тағы келіңіз!")
    lead = t("bs-preview-lead").first.evaluate("e => parseFloat(getComputedStyle(e).fontSize)")
    line = t("bs-preview-line").first.evaluate("e => parseFloat(getComputedStyle(e).fontSize)")
    assert lead > line, (lead, line)
    t("bs-save").click()
    expect(t("bs-problem")).to_have_text("Строка внизу на казахском: не больше 2 строк.")
    t("bs-footer-kk").fill("Instagram: @pickchick")
    t("bs-save").click()
    expect(t("bs-problem")).to_have_text("Строка внизу: заполните оба языка или оставьте оба поля пустыми.")
    t("bs-footer-ru").fill("Инстаграм: @pickchick")
    t("bs-save").click()
    expect(t("bs-problem")).to_have_text("Напишите причину изменения (не меньше 3 символов).")
    texts = t("bs-preview").locator("div").all_inner_texts()
    assert texts == [
        "Рахмет, тағы келіңіз!",
        "Спасибо, приходите ещё!",
        "pickchick.kz",
        "Instagram: @pickchick",
        "Инстаграм: @pickchick",
    ], texts
    clean(page.locator("main"))
    page.screenshot(path=f"{SHOTS}/settings-form-1280.png", full_page=True)

    # The save with its reason: version 1, the history, the delivery state.
    t("bs-reason").fill("Новый адрес, часы и тексты чека")
    t("bs-save").click()
    expect(t("bs-saved")).to_have_text("Настройки сохранены.")
    expect(t("bs-history-row")).to_have_count(1)
    expect(t("bs-history-row").first).to_contain_text("Новый адрес, часы и тексты чека")
    expect(t("bs-history-row").first).to_contain_text("Синтетический владелец")
    expect(t("bs-delivery")).to_contain_text("Справочники кассы ещё не опубликованы")
    expect(t("bs-phone")).to_have_value("+77000000000")
    expect(t("bs-start")).to_have_value("240")
    expect(t("bs-closed-6")).to_be_checked()
    expect(t("bs-save")).to_be_disabled()
    clean(page.locator("main"))
    page.screenshot(path=f"{SHOTS}/settings-saved-1280.png", full_page=True)
    fits(page, "1280 saved")

    # A save in another window: this one is stale, nothing is lost, «Загрузить заново» reads it.
    assert page.request.post(BASE + "/test/other").ok
    t("bs-phone").fill("+7 700 000 00 01")
    t("bs-reason").fill("Новый телефон")
    t("bs-save").click()
    expect(t("bs-error")).to_have_text(
        "Настройки только что изменили в другом окне. Загрузите их заново и повторите."
    )
    expect(t("bs-phone")).to_have_value("+7 700 000 00 01")
    t("bs-reload").click()
    expect(t("bs-history-row")).to_have_count(2)
    expect(t("bs-start")).to_have_value("0")
    expect(t("bs-phone")).to_have_value("+77000000000")
    expect(t("bs-error")).to_have_count(0)

    # A phone: no page scroll sideways, the hours and the history as cards.
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(BASE + "/")
    expect(t("bs-history-row")).to_have_count(2)
    expect(t("bs-day")).to_have_count(7)
    fits(page, "390")
    clean(page.locator("main"))
    page.screenshot(path=f"{SHOTS}/settings-390.png", full_page=True)

    assert not errors, errors
    browser.close()
