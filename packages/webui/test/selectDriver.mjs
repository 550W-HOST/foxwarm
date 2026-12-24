// Drives the shared Select (src/components/Select.tsx) as a desktop user does: press the
// trigger, then click an option in its list. Fixtures run with a fine or absent pointer,
// so the trigger is the combobox button rather than the phone's native select.

/** The model picker stays open for effort edits until dismissed. */
export async function chooseModelOption(page, selector, value) {
  const trigger = await page.waitForSelector(selector, { visible: true })
  if (await trigger.evaluate(el => el.getAttribute('aria-expanded') !== 'true')) await trigger.click()
  const popup = '[data-model-selector-popup]'
  const row = await page.waitForSelector(`${popup} [data-model-option-key=${JSON.stringify(value)}]`, { visible: true })
  await row.click()
  await page.keyboard.press('Escape')
  await page.waitForSelector(popup, { hidden: true })
}

const listSelector = listId => `[id=${JSON.stringify(listId)}]`

const expandedList = (page, trigger, timeout) => page.waitForFunction(element => element.getAttribute('aria-expanded') === 'true' && element.getAttribute('aria-controls'), { timeout }, trigger).then(handle => handle.jsonValue())

async function openList(page, selector) {
  const trigger = await page.waitForSelector(selector)
  const wasOpen = await trigger.evaluate(element => element.getAttribute('aria-expanded') === 'true')
  if (!wasOpen) {
    // A press only opens the list when it reaches the trigger; report what covers it otherwise.
    const cover = await trigger.evaluate(element => {
      element.scrollIntoView({ block: 'nearest' })
      const rect = element.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return hit && !element.contains(hit) ? hit.outerHTML.slice(0, 160) : null
    })
    if (cover) throw new Error(`Select ${selector} is covered by ${cover}`)
    await trigger.click()
  }
  const listId = await expandedList(page, trigger, 5000)
  await page.waitForSelector(listSelector(listId))
  return { trigger, listId, wasOpen }
}

/** Chooses the option with `value`, as `page.select` did for a native select. */
export async function chooseSelectOption(page, selector, value) {
  const { trigger, listId } = await openList(page, selector)
  const option = await page.waitForSelector(`${listSelector(listId)} [role="option"][data-select-option=${JSON.stringify(value)}]`)
  await option.click()
  await page.waitForFunction(element => element.getAttribute('aria-expanded') === 'false', {}, trigger)
}

// MultiSelect (src/components/MultiSelect.tsx): `selector` names its trigger (the field's id). Its
// list is an anchored panel with a fine pointer and a full-screen sheet with a coarse one; both stay
// open while options are checked.
const MULTI_POPUP = '[data-multi-select-panel], [data-multi-select-sheet]'

/** Opens a MultiSelect's list unless it is open already. */
export async function openMultiSelect(page, selector) {
  const trigger = await page.waitForSelector(`${selector}:not(:disabled)`, { visible: true })
  if (await trigger.evaluate(element => element.getAttribute('aria-expanded') !== 'true')) await trigger.click()
  await page.waitForFunction(element => element.getAttribute('aria-expanded') === 'true', {}, trigger)
  await page.waitForSelector(MULTI_POPUP, { visible: true })
  return trigger
}

/** Checks or unchecks the option with `value`, leaving the list open. */
export async function toggleMultiSelectOption(page, selector, value) {
  await openMultiSelect(page, selector)
  const row = await page.waitForSelector(`:is(${MULTI_POPUP}) [data-multi-select-option=${JSON.stringify(value)}]`, { visible: true })
  const before = await row.evaluate(element => element.getAttribute('aria-selected'))
  await row.click()
  await page.waitForFunction((element, previous) => !element.isConnected || element.getAttribute('aria-selected') !== previous, {}, row, before)
}

/** Closes a MultiSelect's list: Done in the sheet, Escape in the panel. */
export async function closeMultiSelect(page, selector) {
  const trigger = await page.waitForSelector(selector)
  if (await trigger.evaluate(element => element.getAttribute('aria-expanded') !== 'true')) return
  const done = await page.$('[data-multi-select-sheet] [data-multi-select-done]')
  if (done) await done.click()
  else {
    await page.focus('[data-multi-select-panel] [data-multi-select-search]')
    await page.keyboard.press('Escape')
  }
  await page.waitForFunction(element => element.getAttribute('aria-expanded') === 'false', {}, trigger)
}

/** The options of a Select as `{ value, label, disabled }`, leaving it closed. */
export async function readSelectOptions(page, selector) {
  const { trigger, listId, wasOpen } = await openList(page, selector)
  const options = await page.$$eval(`${listSelector(listId)} [role="option"]`, items => items.map(item => ({
    value: item.getAttribute('data-select-option'),
    label: item.textContent,
    disabled: item.getAttribute('aria-disabled') === 'true',
  })))
  if (!wasOpen) {
    await trigger.focus()
    await page.keyboard.press('Escape')
    await page.waitForFunction(element => element.getAttribute('aria-expanded') === 'false', {}, trigger)
  }
  return options
}
