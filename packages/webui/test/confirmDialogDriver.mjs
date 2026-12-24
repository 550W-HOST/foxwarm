// Answers the WebUI's in-app confirmation (ConfirmDialog) the way tests answered window.confirm.

/**
 * Waits for the next confirmation on `page`, runs `whileOpen` if given (to change things while the
 * question is open), then confirms or cancels it. Resolves with the dialog's title.
 */
export async function answerConfirm(page, accept, whileOpen) {
  const dialog = await page.waitForSelector('dialog[data-confirm-dialog][open]', { visible: true, timeout: 15_000 })
  const title = await dialog.$eval('h2', heading => heading.textContent)
  if (whileOpen) await whileOpen()
  await dialog.$eval(accept ? '[data-confirm-dialog-confirm]' : '[data-confirm-dialog-cancel]', button => button.click())
  return title
}

/** Confirms or cancels a confirmation if one opens within `ms`; resolves with its title, or null. */
export async function answerConfirmIfAsked(page, accept, ms = 1000) {
  const dialog = await page.waitForSelector('dialog[data-confirm-dialog][open]', { visible: true, timeout: ms }).catch(() => null)
  if (!dialog) return null
  const title = await dialog.$eval('h2', heading => heading.textContent)
  await dialog.$eval(accept ? '[data-confirm-dialog-confirm]' : '[data-confirm-dialog-cancel]', button => button.click())
  return title
}
