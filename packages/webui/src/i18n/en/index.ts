// The English catalog, bundled with the app. Each area file holds the keys of one extracted UI
// area, all starting with `<area>.`; the zh-CN directory mirrors these files.
import agentCreation from './agentCreation'
import common from './common'
import format from './format'
import historySearch from './historySearch'
import language from './language'
import nodeSetup from './nodeSetup'
import nodes from './nodes'
import runtimeStatus from './runtimeStatus'
import sessionList from './sessionList'
import sessionRow from './sessionRow'
import sidebar from './sidebar'
import system from './system'
import systemActivity from './systemActivity'
import systemAgents from './systemAgents'
import systemNodes from './systemNodes'
import systemTimers from './systemTimers'
import systemUsage from './systemUsage'
import systemWebhooks from './systemWebhooks'
import tasks from './tasks'
import type { Catalog } from '../types'

const en = { ...agentCreation, ...common, ...format, ...historySearch, ...language, ...nodeSetup, ...nodes, ...runtimeStatus, ...sessionList, ...sessionRow, ...sidebar, ...system, ...systemActivity, ...systemAgents, ...systemNodes, ...systemTimers, ...systemUsage, ...systemWebhooks, ...tasks } as const satisfies Catalog

export type EnglishCatalog = typeof en
export default en
